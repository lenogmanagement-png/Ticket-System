---
name: Published filesystem durability
description: Replit's published filesystem cannot satisfy a durable SQLite requirement merely by changing deployment type.
---

Do not recommend switching from Autoscale to Reserved VM as sufficient protection for an existing local SQLite database.

**Why:** Official Replit documentation checked on 2026-10-12 states that published application filesystems on both Autoscale and Reserved VM reset when republishing. A different deployment type alone does not provide durable database storage.

**How to apply:** Recheck current documentation when choosing a persistence strategy. Do not declare container-local storage durable through configuration flags merely to pass startup checks.
