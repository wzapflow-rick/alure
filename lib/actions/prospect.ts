'use server'

import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { pool } from '@/lib/db'
import { failure, type ActionState } from '@/lib/actions/shared'
import { dspAuthed } from '@/lib/dsp/session'
import { checkerInstance } from '@/lib/dsp/instances'
import { loadProspectSettings } from '@/lib/prospect/queries'
import { MAX_PAGES, serpApiKey } from '@/lib/prospect/serpapi'
import { runVerification, summarize } from '@/lib/prospect/verify'
import { runProspectSearchTick } from '@/lib/prospect/worker'

function refresh() {
  revalidatePath('/disparos', 'layout')
}

const idSchema = z.string().regex(/^\d+$/, 'Registro inválido.')

const searchSchema = z.object({
  query: z.string().trim().min(2, 'Diga o que buscar (ex.: loja de móveis).'),
  location: z.string().trim(),
  pages: z.coerce.number().int().min(0).max(MAX_PAGES),
})

function splitSearchValues(value: string) {
  return [...new Set(value.split(/[;\n\r]+/).map((part) => part.trim()).filter(Boolean))]
}

export async function runProspectSearch(_: ActionState, fd: FormData): Promise<ActionState> {
  let searchId: string
  try {
    const user = await dspAuthed()
    if (!serpApiKey()) return { ok: false, message: 'Configure SERPAPI_API_KEY nas variáveis do projeto de hospedagem.' }
    const v = searchSchema.parse({ query: fd.get('query'), location: fd.get('location') ?? '', pages: fd.get('pages') || 1 })
    const terms = splitSearchValues(v.query)
    if (!terms.length) return { ok: false, message: 'Informe ao menos um termo de busca.' }
    const locations = splitSearchValues(v.location)
    const queries = (locations.length ? locations : ['']).flatMap((location) =>
      terms.map((term) => (location ? `${term} em ${location}` : term)),
    )
    const shortList = (values: string[]) => values.length <= 3 ? values.join('; ') : `${values.slice(0, 3).join('; ')} (+${values.length - 3})`
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO prospect_searches (company_id, query, location, pages, status)
         VALUES ($1, $2, NULLIF($3, ''), $4, 'running') RETURNING id::text`,
        [user.companyId, shortList(terms), shortList(locations), v.pages],
      )
      searchId = rows[0].id
      await client.query(
        `INSERT INTO prospect_search_tasks (company_id, search_id, query, page_limit)
         SELECT $1, $2, query, NULLIF($4, 0)
           FROM unnest($3::text[]) AS t(query)`,
        [user.companyId, searchId, queries, v.pages],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    after(async () => {
      try {
        await runProspectSearchTick()
      } catch (error) {
        console.error('[prospeccao] worker failed', (error as Error).message)
      }
    })
  } catch (e) {
    return failure(e)
  }
  refresh()
  redirect(`/disparos/prospeccao?ver=b${searchId}`)
}

export async function verifyProspectsNow(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const user = await dspAuthed()
    const raw = String(fd.get('search_id') ?? '')
    const searchId = raw ? idSchema.parse(raw) : null
    const rawListId = String(fd.get('list_id') ?? '')
    const listId = rawListId ? idSchema.parse(rawListId) : null
    if (searchId && listId) return { ok: false, message: 'Escolha uma busca ou uma lista para verificar.' }
    if (listId) {
      const { rows } = await pool.query(
        `SELECT 1 FROM prospect_lists WHERE id = $1 AND company_id = $2`,
        [listId, user.companyId],
      )
      if (!rows[0]) return { ok: false, message: 'Lista não encontrada.' }
    }
    const settings = await loadProspectSettings(user.companyId)
    if (!settings.wa_check_enabled && !settings.site_scan_enabled) {
      return { ok: false, message: 'A verificação está desligada. Ative acima para checar os números.' }
    }
    const checker = await checkerInstance(user.companyId)
    if (settings.wa_check_enabled && !checker) {
      return { ok: false, message: 'Conecte um número em Números para checar quem tem WhatsApp.' }
    }
    const r = await runVerification(user.companyId, { searchId, listId, limit: 200, instance: checker ?? undefined })
    refresh()
    const summary = summarize(r)
    return { ok: !r.error, message: listId ? `Lista verificada: ${summary}` : summary }
  } catch (e) {
    return failure(e)
  }
}

export async function saveProspectSettings(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const user = await dspAuthed()
    const cap = z.coerce.number().int().min(20, 'Mínimo de 20 por dia.').max(2000, 'Máximo de 2000 por dia.').parse(fd.get('daily_check_cap'))
    await pool.query(
      `UPDATE prospect_settings SET wa_check_enabled = $1, site_scan_enabled = $2, auto_check = $3, require_whatsapp = $4,
              daily_check_cap = $5, updated_at = now() WHERE id = $6`,
      [fd.get('wa_check_enabled') === 'on', fd.get('site_scan_enabled') === 'on', fd.get('auto_check') === 'on', fd.get('require_whatsapp') === 'on', cap, user.companyId],
    )
    refresh()
    return { ok: true, message: 'Verificação atualizada.' }
  } catch (e) {
    return failure(e)
  }
}

function slugify(name: string) {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30)
}

export async function addToProspectList(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const user = await dspAuthed()
    await loadProspectSettings(user.companyId)
    const ids = fd.getAll('ids').map(String).filter((id) => /^\d+$/.test(id))
    if (!ids.length) return { ok: false, message: 'Marque pelo menos um contato.' }
    let listId = String(fd.get('list_id') ?? '')
    let listName: string
    if (listId) {
      idSchema.parse(listId)
      const { rows } = await pool.query<{ name: string }>(`SELECT name FROM prospect_lists WHERE id = $1 AND company_id = $2`, [listId, user.companyId])
      if (!rows[0]) return { ok: false, message: 'Lista não encontrada.' }
      listName = rows[0].name
    } else {
      listName = z.string().trim().min(2, 'Dê um nome à lista ou escolha uma existente.').max(60).parse(String(fd.get('list_name') ?? ''))
      const base = slugify(listName) || 'lista'
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO prospect_lists (company_id, name, tag)
         VALUES ($3, $1, 'prosp-' || $2 || CASE WHEN EXISTS (SELECT 1 FROM prospect_lists WHERE company_id = $3 AND tag = 'prosp-' || $2)
                                            THEN '-' || (SELECT count(*) + 1 FROM prospect_lists WHERE company_id = $3) ELSE '' END)
         RETURNING id::text`,
        [listName, base, user.companyId],
      )
      listId = rows[0].id
    }

    const { rowCount } = await pool.query(
      `INSERT INTO prospect_list_items (list_id, prospect_id)
       SELECT $1, p.id FROM prospects p WHERE p.id = ANY($2::bigint[]) AND p.company_id = $3 ON CONFLICT DO NOTHING`,
      [listId, ids, user.companyId],
    )
    refresh()
    return { ok: true, message: `${rowCount ?? 0} adicionados à lista “${listName}”.` }
  } catch (e) {
    return failure(e)
  }
}

async function syncListToContacts(companyId: string, id: string) {
  const settings = await loadProspectSettings(companyId)
  const { rows: lists } = await pool.query<{ name: string; tag: string }>(
    `SELECT name, tag FROM prospect_lists WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  )
  const list = lists[0]
  if (!list) return null

  const { rows } = await pool.query<{ inserted: boolean }>(
      `INSERT INTO broadcast_contacts (company_id, phone, name, tags, source, wa_exists, wa_checked_at)
       SELECT DISTINCT ON (COALESCE(p.site_whatsapp, p.phone))
              $5::bigint, COALESCE(p.site_whatsapp, p.phone), p.name, ARRAY[$2::text], 'Prospecção: ' || $3,
              CASE WHEN p.wa_status = 'yes' THEN true END, CASE WHEN p.wa_status = 'yes' THEN p.wa_checked_at END
         FROM prospect_list_items i JOIN prospects p ON p.id = i.prospect_id
        WHERE i.list_id = $1 AND COALESCE(p.site_whatsapp, p.phone) IS NOT NULL
          AND (p.wa_status = 'yes' OR (NOT $4 AND p.wa_status IN ('pending','error')))
       ON CONFLICT (company_id, phone) DO UPDATE SET
         name = COALESCE(broadcast_contacts.name, EXCLUDED.name),
         tags = ARRAY(SELECT DISTINCT unnest(broadcast_contacts.tags || EXCLUDED.tags)),
         wa_exists = COALESCE(EXCLUDED.wa_exists, broadcast_contacts.wa_exists),
         wa_checked_at = COALESCE(EXCLUDED.wa_checked_at, broadcast_contacts.wa_checked_at)
       RETURNING (xmax = 0) AS inserted`,
      [id, list.tag, list.name, settings.require_whatsapp, companyId],
    )
  if (rows.length) {
    await pool.query(`UPDATE prospect_lists SET exported_at = now(), exported_count = $2 WHERE id = $1`, [id, rows.length])
  }
  return { tag: list.tag, total: rows.length, created: rows.filter((r) => r.inserted).length, requireWhatsapp: settings.require_whatsapp }
}

export async function exportProspectList(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const user = await dspAuthed()
    if (fd.get('consent') !== 'on') {
      return { ok: false, message: 'Confirme que esses contatos autorizaram receber mensagens da ALURE pelo WhatsApp.' }
    }
    const id = idSchema.parse(String(fd.get('id')))
    const synced = await syncListToContacts(user.companyId, id)
    if (!synced) return { ok: false, message: 'Lista não encontrada.' }
    if (!synced.total) {
      return {
        ok: false,
        message: synced.requireWhatsapp
          ? 'Nenhum contato com WhatsApp confirmado nesta lista. Rode a verificação primeiro.'
          : 'Nenhum contato com telefone nesta lista.',
      }
    }
    refresh()
    return {
      ok: true,
      message: `${synced.total} contatos com a etiqueta “${synced.tag}” (${synced.created} novos). Crie a campanha escolhendo essa etiqueta.`,
    }
  } catch (e) {
    return failure(e)
  }
}

export async function deleteProspectList(_: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const user = await dspAuthed()
    const id = idSchema.parse(String(fd.get('id')))
    await pool.query(`DELETE FROM prospect_lists WHERE id = $1 AND company_id = $2`, [id, user.companyId])
    refresh()
    return { ok: true }
  } catch (e) {
    return failure(e)
  }
}
