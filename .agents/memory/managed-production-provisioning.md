---
name: Managed production database provisioning
description: Why a live deployment and DATABASE_URL metadata do not prove a production database exists
---
A published site can still lack a Replit-managed production database. Do not treat a runtime-managed DATABASE_URL entry as proof that one has been provisioned.

**Why:** The project had an active published URL and DATABASE_URL in production environment metadata, but the schema-diff service explicitly reported no production database. This distinction was missed during the earlier startup checks.

**How to apply:** Check managed production database availability separately from deployment health. For legacy projects, official documentation directs the user to Publishing → Adjust settings → Production database settings → Create production database, followed by publishing. Review the development-data initialization choice separately; workspace data is not a verified live backup. Do not substitute startup DDL or a development connection.
