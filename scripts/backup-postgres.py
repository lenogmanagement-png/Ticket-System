#!/usr/bin/env python3
"""Prepare or create a logical backup. Default is an offline plan, never a restore.

BACKUP_DATABASE_URL is required. --execute also requires the exact target ID from
the plan. Scheduling, remote encrypted storage and production use require approval.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlsplit, parse_qs, unquote


def target_config(raw):
    url = urlsplit(raw)
    if url.scheme not in ('postgres', 'postgresql') or not url.hostname or not url.path.strip('/'):
        raise ValueError('An explicit PostgreSQL target URL is required')
    identity = {'host': url.hostname, 'port': url.port or 5432, 'database': unquote(url.path[1:])}
    target_id = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    settings = {'PGHOST': identity['host'], 'PGPORT': str(identity['port']),
                'PGDATABASE': identity['database'], 'PGUSER': unquote(url.username or ''),
                'PGPASSWORD': unquote(url.password or ''), 'PGCONNECT_TIMEOUT': '10',
                'PGAPPNAME': 'lenog-approved-backup',
                'PGOPTIONS': '-c default_transaction_read_only=on'}
    allowed = {'sslmode': 'PGSSLMODE', 'sslrootcert': 'PGSSLROOTCERT',
               'sslcert': 'PGSSLCERT', 'sslkey': 'PGSSLKEY',
               'channel_binding': 'PGCHANNELBINDING'}
    for key, values in parse_qs(url.query).items():
        if key not in allowed or len(values) != 1:
            raise ValueError('Unsupported connection parameter; review backup TLS/connection settings')
        settings[allowed[key]] = values[0]
    return identity, target_id, settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--approved-target-id')
    parser.add_argument('--output-dir')
    args = parser.parse_args()
    raw = os.environ.get('BACKUP_DATABASE_URL')
    if not raw:
        parser.error('BACKUP_DATABASE_URL is required; no connection was attempted')
    identity, target_id, settings = target_config(raw)
    if not args.execute:
        print(json.dumps({'mode': 'offline-plan', 'target': identity, 'target_id': target_id,
                          'database_connected': False, 'backup_created': False,
                          'requirements': ['Explicit production approval before scheduling/executing',
                                           'Upload encrypted archive outside the app filesystem',
                                           'Verify remote checksum and retention',
                                           'Test restoration into a separate approved database']}))
        return
    if args.approved_target_id != target_id or not args.output_dir:
        parser.error('--execute requires matching --approved-target-id and --output-dir; no connection attempted')
    parent = Path(args.output_dir).resolve()
    if not parent.is_dir():
        parser.error('Output parent must already exist on the approved backup worker')
    # A unique directory/file preserves every prior archive and failure artifact.
    directory = Path(tempfile.mkdtemp(prefix='lenog-postgres-', dir=parent))
    directory.chmod(0o700)
    archive = directory / 'database.dump'
    env = {k: v for k, v in os.environ.items() if not k.startswith('PG')
           and k not in ('DATABASE_URL', 'TARGET_DATABASE_URL', 'BACKUP_DATABASE_URL')}
    env.update(settings)
    fd = os.open(archive, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'wb') as output:
        result = subprocess.run(['pg_dump', '--format=custom', '--no-owner', '--no-privileges',
                                 '--lock-wait-timeout=10s'], env=env, stdout=output,
                                stderr=subprocess.PIPE, timeout=3600)
        output.flush(); os.fsync(output.fileno())
    if result.returncode or not archive.stat().st_size:
        raise RuntimeError('Backup failed; partial archive preserved; no database records changed')
    listing = subprocess.run(['pg_restore', '--list', str(archive)], env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    if listing.returncode:
        raise RuntimeError('Archive inspection failed; preserve artifact and investigate')
    digest = hashlib.sha256()
    with archive.open('rb') as data:
        for chunk in iter(lambda: data.read(1024 * 1024), b''):
            digest.update(chunk)
    manifest = {'captured_at': datetime.now(timezone.utc).isoformat(), 'target': identity,
                'target_id': target_id, 'archive': str(archive), 'bytes': archive.stat().st_size,
                'sha256': digest.hexdigest(), 'archive_toc_valid': True,
                'restore_tested': False, 'remote_storage_verified': False,
                'automatic_schedule_configured': False, 'production_records_modified': False}
    fd = os.open(directory / 'manifest.json', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(manifest, output, indent=2); output.write('\n')
    print(json.dumps(manifest))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        # Do not echo connection strings or stderr containing credentials.
        print(json.dumps({'status': 'refused-or-failed', 'error_type': type(error).__name__}))
        raise SystemExit(1)
