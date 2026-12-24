-- Universe Accounting Engine — migration 020
-- Add a 2025 US GAAP version marker and make the starter chart usable for historical periods.

BEGIN;

INSERT INTO accounting.standard_versions(standard_id,version_label,effective_from,effective_to,source_url,notes)
SELECT id,'US-GAAP-2025',DATE '2025-01-01',DATE '2025-12-31','https://fasb.org/standards',
  'Internal period marker for 2025 reporting. FASB ASC remains authoritative; this is not a complete Codification snapshot.'
FROM accounting.accounting_standards WHERE standard_code='US_GAAP'
ON CONFLICT DO NOTHING;

UPDATE reporting.chart_templates ct
SET effective_from=DATE '2025-01-01',
    metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('effective_from_adjustment','2025-01-01','note','Internal starter chart; not a FASB-prescribed chart.')
FROM accounting.accounting_standards s
WHERE s.id=ct.standard_id AND s.standard_code='US_GAAP' AND ct.template_code='USGAAP_BASE';

INSERT INTO accounting.schema_migrations(version,description)
VALUES ('020','Add 2025 US GAAP version marker and historical starter chart effective date')
ON CONFLICT (version) DO NOTHING;

COMMIT;
