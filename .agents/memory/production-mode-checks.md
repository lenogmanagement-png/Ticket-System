---
name: Production-mode versus production-target checks
description: Why workspace production-mode diagnostics do not verify the published database
---
Setting NODE_ENV to production in a workspace command does not replace its database connection with the published application's connection.

**Why:** A storage diagnostic reported a production environment after only the runtime flag changed, while still reading the workspace database. That output can be mistaken for proof that live records were preserved.

**How to apply:** Describe these as production-mode smoke checks. Verify the actual published target separately through production read-only queries and post-publish HTTP checks; never infer live data recovery from workspace counts.
