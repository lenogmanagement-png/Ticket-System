---
name: Isolated PostgreSQL test capacity
description: Avoid false fixture failures when concurrent PostgreSQL/browser suites exhaust workspace capacity.
---

Run suites that start several independent PostgreSQL clusters and browsers with
`--test-concurrency=1` when concurrent fixture initialization approaches its timeout.

**Why:** Parallel integrated routing coverage produced failed or timed-out
`initdb` fixtures even though individual application assertions passed. The same
focused suite passed completely when run serially without application changes.

**How to apply:** Distinguish fixture setup/resource failures from application
assertions before changing code or increasing deadlines. Keep tests isolated;
do not reuse the preview or any live database to reduce test cost.
