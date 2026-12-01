-- ALURE OS · 022 · Fila durável para buscas grandes no Google Maps.
-- Depende das tabelas de prospecção e empresas das migrações 014 e 021.

CREATE TABLE IF NOT EXISTS prospect_search_tasks (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES dsp_companies(id) ON DELETE CASCADE,
  search_id    bigint NOT NULL REFERENCES prospect_searches(id) ON DELETE CASCADE,
  query        text NOT NULL,
  page_limit   integer,
  pages_done   integer NOT NULL DEFAULT 0,
  next_start   integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
  attempts     smallint NOT NULL DEFAULT 0,
  error        text,
  claimed_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS prospect_search_tasks_queue_idx
  ON prospect_search_tasks (status, id);
CREATE INDEX IF NOT EXISTS prospect_search_tasks_search_idx
  ON prospect_search_tasks (search_id, status);
