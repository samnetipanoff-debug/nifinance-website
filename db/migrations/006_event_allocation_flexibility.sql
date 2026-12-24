-- Universe Accounting Engine — migration 006
-- Allow one bank movement to be allocated across multiple economic events and journals.

BEGIN;

DROP INDEX IF EXISTS accounting.entry_sources_source_transaction_uidx;

ALTER TABLE accounting.event_journal_links
  DROP CONSTRAINT event_journal_links_pkey;

ALTER TABLE accounting.event_journal_links
  ADD CONSTRAINT event_journal_links_pkey
  PRIMARY KEY (workspace_id, event_id, book_id, journal_entry_id);

CREATE INDEX event_journal_links_entry_idx
  ON accounting.event_journal_links(workspace_id, book_id, journal_entry_id);

INSERT INTO accounting.schema_migrations(version, description)
VALUES ('006','Allow split source allocations and multiple event journals per book');

COMMIT;
