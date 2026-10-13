-- Explicit PostgreSQL upgrade: widen only the attachment MIME allowlist.
-- Existing ticket and attachment rows/bytes are never updated or rewritten.
ALTER TABLE public.ticket_attachments
  DROP CONSTRAINT ticket_attachments_mime_type_check,
  ADD CONSTRAINT ticket_attachments_mime_type_check
    CHECK (mime_type IN ('image/jpeg', 'image/png', 'application/pdf'));
