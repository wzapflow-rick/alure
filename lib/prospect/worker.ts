import 'server-only'
import { pool } from '@/lib/db'
import { checkerInstance } from '@/lib/dsp/instances'
import { normalizePhone } from '@/lib/broadcast/text'
import { loadProspectSettings } from '@/lib/prospect/queries'
import { searchGoogleMapsPage } from '@/lib/prospect/serpapi'
import { runVerification } from '@/lib/prospect/verify'

type SearchTask = {
  id: string
  search_id: string
  company_id: string
  query: string
  page_limit: number | null
  pages_done: number
  next_start: number
  attempts: number
}

async function claimTasks(limit: number): Promise<SearchTask[]> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const stale = await client.query<{ search_id: string }>(
      `UPDATE prospect_search_tasks
          SET status = 'failed', claimed_at = NULL, error = COALESCE(error, 'Busca interrompida após três tentativas.'), updated_at = now()
        WHERE status = 'running' AND claimed_at < now() - interval '5 minutes' AND attempts >= 3
        RETURNING search_id::text`,
    )
    const { rows } = await client.query<SearchTask>(
      `SELECT id::text, search_id::text, company_id::text, query, page_limit, pages_done, next_start, attempts
         FROM prospect_search_tasks
        WHERE attempts < 3 AND (status = 'pending' OR (status = 'running' AND claimed_at < now() - interval '5 minutes'))
        ORDER BY id
        FOR UPDATE SKIP LOCKED
        LIMIT $1`,
      [limit],
    )
    if (rows.length) {
      await client.query(
        `UPDATE prospect_search_tasks SET status = 'running', claimed_at = now(), attempts = attempts + 1
          WHERE id = ANY($1::bigint[])`,
        [rows.map((row) => row.id)],
      )
    }
    await client.query('COMMIT')
    for (const searchId of new Set(stale.rows.map((row) => row.search_id))) await updateSearchStatus(searchId, 0)
    return rows.map((row) => ({ ...row, attempts: row.attempts + 1 }))
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function updateSearchStatus(searchId: string, inserted: number) {
  const { rows } = await pool.query<{ status: 'running' | 'done' | 'failed' }>(
    `UPDATE prospect_searches s
        SET found = (SELECT count(*)::int FROM prospects p WHERE p.company_id = s.company_id AND p.search_id = s.id),
            created = created + $2,
            status = CASE
              WHEN EXISTS (SELECT 1 FROM prospect_search_tasks t WHERE t.search_id = s.id AND t.status IN ('pending','running')) THEN 'running'
              WHEN EXISTS (SELECT 1 FROM prospect_search_tasks t WHERE t.search_id = s.id AND t.status = 'failed') THEN 'failed'
              ELSE 'done'
            END,
            error = (SELECT left(string_agg(t.query || ': ' || t.error, '; '), 300)
                       FROM prospect_search_tasks t WHERE t.search_id = s.id AND t.status = 'failed')
      WHERE s.id = $1 AND s.status = 'running'
      RETURNING status`,
    [searchId, inserted],
  )
  return rows[0]?.status
}

async function processTask(task: SearchTask) {
  let searchStatus: 'running' | 'done' | 'failed' | undefined
  try {
    const page = await searchGoogleMapsPage(task.query, task.next_start)
    const client = await pool.connect()
    let inserted = 0
    let finished = false
    try {
      await client.query('BEGIN')
      if (page.places.length) {
        const { rows } = await client.query<{ inserted: boolean }>(
          `INSERT INTO prospects (company_id, place_id, search_id, name, category, address, phone_raw, phone, website, rating, reviews, wa_status)
           SELECT $11, t.place_id, $1, t.name, NULLIF(t.category, ''), NULLIF(t.address, ''), NULLIF(t.phone_raw, ''), NULLIF(t.phone, ''),
                  NULLIF(t.website, ''), t.rating, t.reviews,
                  CASE WHEN t.phone = '' AND t.website = '' THEN 'no_phone' ELSE 'pending' END
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::numeric[], $10::int[])
                  AS t(place_id, name, category, address, phone_raw, phone, website, rating, reviews)
           ON CONFLICT (company_id, place_id) DO UPDATE SET
             search_id = EXCLUDED.search_id, name = EXCLUDED.name, category = EXCLUDED.category, address = EXCLUDED.address,
             phone_raw = EXCLUDED.phone_raw, website = EXCLUDED.website, rating = EXCLUDED.rating, reviews = EXCLUDED.reviews,
             phone = EXCLUDED.phone,
             wa_status = CASE WHEN prospects.phone IS DISTINCT FROM EXCLUDED.phone THEN EXCLUDED.wa_status ELSE prospects.wa_status END,
             site_checked_at = CASE WHEN prospects.website IS DISTINCT FROM EXCLUDED.website THEN NULL ELSE prospects.site_checked_at END
           RETURNING (xmax = 0) AS inserted`,
          [
            task.search_id,
            page.places.map((place) => place.placeId),
            page.places.map((place) => place.name),
            page.places.map((place) => place.category ?? ''),
            page.places.map((place) => place.address ?? ''),
            page.places.map((place) => place.phone ?? ''),
            page.places.map((place) => (place.phone ? normalizePhone(place.phone) ?? '' : '')),
            page.places.map((place) => place.website ?? ''),
            page.places.map((place) => place.rating),
            page.places.map((place) => place.reviews),
            task.company_id,
          ],
        )
        inserted = rows.filter((row) => row.inserted).length
      }

      const pagesDone = task.pages_done + 1
      finished = page.nextStart === null || (task.page_limit !== null && pagesDone >= task.page_limit)
      await client.query(
        `UPDATE prospect_search_tasks
            SET pages_done = $2, next_start = $3, status = $4, claimed_at = NULL, attempts = 0, error = NULL, updated_at = now()
          WHERE id = $1`,
        [task.id, pagesDone, page.nextStart ?? task.next_start, finished ? 'done' : 'pending'],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }

    searchStatus = await updateSearchStatus(task.search_id, inserted)
  } catch (error) {
    const message = (error as Error).message.slice(0, 300)
    const state = task.attempts >= 3 ? 'failed' : 'pending'
    await pool.query(
      `UPDATE prospect_search_tasks SET status = $2, claimed_at = NULL, error = $3, updated_at = now() WHERE id = $1`,
      [task.id, state, message],
    )
    searchStatus = await updateSearchStatus(task.search_id, 0)
  }

  if (searchStatus === 'done') {
    try {
      const settings = await loadProspectSettings(task.company_id)
      if (settings.auto_check && (settings.wa_check_enabled || settings.site_scan_enabled)) {
        const checker = await checkerInstance(task.company_id)
        if (checker || !settings.wa_check_enabled) {
          await runVerification(task.company_id, { searchId: task.search_id, limit: 150, instance: checker ?? undefined })
        }
      }
    } catch (error) {
      console.error('[prospeccao] verification failed', (error as Error).message)
    }
  }
}

export async function runProspectSearchTick(limit = 8) {
  const tasks = await claimTasks(limit)
  await Promise.all(tasks.map(processTask))
  return { pages: tasks.length }
}
