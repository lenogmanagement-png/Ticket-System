#!/usr/bin/env python3
"""Validate or insert missing ticket records without replacing a database.

Dry-run is the default. --apply requires a new backup filename. Source accounts
must already match the target by ID and stable local identity. Any conflicting
ticket, history, comment or image aborts the entire operation.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3

TABLES = [('tickets', 'id'), ('ticket_events', 'id'),
          ('ticket_comments', 'id'), ('ticket_attachments', 'ticket_id')]


def connect(path, mode):
    return sqlite3.connect(Path(path).resolve().as_uri() + '?mode=' + mode,
                           uri=True, timeout=30, isolation_level=None)


def rows(connection, table):
    if not connection.execute('SELECT 1 FROM sqlite_master WHERE type=? AND name=?',
                              ('table', table)).fetchone():
        return [], []
    cursor = connection.execute(f'SELECT * FROM "{table}"')
    return [column[0] for column in cursor.description], cursor.fetchall()


def check_integrity(connection):
    if connection.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        raise ValueError('Database integrity check failed')
    if connection.execute('PRAGMA foreign_key_check').fetchall():
        raise ValueError('Database contains broken foreign keys')


def recover(source_path, target_path, apply=False, backup_path=None):
    if Path(source_path).resolve() == Path(target_path).resolve():
        raise ValueError('Source and target must be different files')
    if apply and not backup_path:
        raise ValueError('--apply requires a new --backup file')
    source = connect(source_path, 'ro')
    target = connect(target_path, 'rw' if apply else 'ro')
    backup_created = None
    try:
        source.execute('BEGIN')
        target.execute('PRAGMA foreign_keys=ON')
        target.execute('PRAGMA synchronous=FULL')
        target.execute('BEGIN IMMEDIATE' if apply else 'BEGIN')
        check_integrity(source)
        check_integrity(target)
        # Roles, account status, passwords and profiles are never written.
        identities = dict((row[0], row[1:]) for row in target.execute(
            'SELECT id, email, password_hash, created_at FROM users'))
        for row in source.execute('SELECT id, email, password_hash, created_at FROM users'):
            if identities.get(row[0]) != row[1:]:
                raise ValueError(f'Account identity missing or conflicting at user ID {row[0]}')

        plan = []
        counts = {}
        for table, key in TABLES:
            columns, records = rows(source, table)
            target_columns, target_records = rows(target, table)
            if table in ('tickets', 'ticket_events') and not columns:
                raise ValueError(f'Source is missing {table}')
            if not target_columns or any(column not in target_columns for column in columns):
                raise ValueError(f'Target schema incompatible for {table}; no migration performed')
            index = target_columns.index(key)
            existing = {row[index]: dict(zip(target_columns, row)) for row in target_records}
            missing = []
            for record in records:
                data = dict(zip(columns, record))
                old = existing.get(data[key])
                if old is None:
                    missing.append(record)
                elif any(old[column] != data[column] for column in columns):
                    raise ValueError(f'Conflicting {table} record at ID {data[key]}; nothing restored')
            counts[table] = len(missing)
            plan.append((table, columns, missing))

        if apply and any(counts.values()):
            # The write lock prevents concurrent ticket changes while a separate
            # read connection makes a WAL-consistent pre-recovery backup.
            backup = Path(backup_path).resolve()
            descriptor = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(descriptor)
            backup_created = str(backup)
            reader = connect(target_path, 'ro')
            destination = sqlite3.connect(backup)
            try:
                reader.backup(destination)
                check_integrity(destination)
            finally:
                destination.close()
                reader.close()
            for table, columns, records in plan:
                if records:
                    names = ','.join(f'"{column}"' for column in columns)
                    placeholders = ','.join('?' for _ in columns)
                    target.executemany(f'INSERT INTO "{table}" ({names}) VALUES ({placeholders})', records)
            # Never lower existing counters or reuse IDs allocated in the backup.
            for name, sequence in source.execute('SELECT name, seq FROM sqlite_sequence'):
                if name in ('tickets', 'ticket_events', 'ticket_comments'):
                    target.execute('UPDATE sqlite_sequence SET seq=max(seq, ?) WHERE name=?', (sequence, name))
            check_integrity(target)
        target.execute('COMMIT' if apply else 'ROLLBACK')
        return {'applied': apply, 'inserted' if apply else 'recoverable': counts,
                'pre_recovery_backup': backup_created,
                'backup_sha256': hashlib.sha256(Path(backup_created).read_bytes()).hexdigest() if backup_created else None}
    except Exception:
        if target.in_transaction:
            target.execute('ROLLBACK')
        raise
    finally:
        source.close()
        target.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--target', required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--backup')
    arguments = parser.parse_args()
    try:
        print(json.dumps(recover(arguments.source, arguments.target, arguments.apply, arguments.backup)))
    except (ValueError, sqlite3.Error, OSError) as error:
        parser.exit(1, f'Recovery refused: {error}\n')
