import 'server-only'

export type MapsPlace = {
  placeId: string
  name: string
  category: string | null
  address: string | null
  phone: string | null
  website: string | null
  rating: number | null
  reviews: number | null
}

type RawPlace = {
  place_id?: string
  data_id?: string
  title?: string
  type?: string
  address?: string
  phone?: string
  website?: string
  rating?: number
  reviews?: number
}

type SerpResponse = {
  error?: string
  local_results?: RawPlace[]
  place_results?: RawPlace
  serpapi_pagination?: { next?: string }
}

export const MAX_PAGES = 6

export function serpApiKey() {
  return (process.env.SERPAPI_API_KEY ?? process.env.SERPAPI_KEY ?? process.env.SERP_API_KEY)?.trim() || null
}

function toPlace(r: RawPlace): MapsPlace | null {
  const placeId = r.place_id ?? r.data_id
  if (!placeId || !r.title) return null
  return {
    placeId,
    name: r.title.slice(0, 200),
    category: r.type?.slice(0, 120) ?? null,
    address: r.address?.slice(0, 300) ?? null,
    phone: r.phone?.slice(0, 40) ?? null,
    website: r.website?.slice(0, 500) ?? null,
    rating: typeof r.rating === 'number' ? r.rating : null,
    reviews: typeof r.reviews === 'number' ? r.reviews : null,
  }
}

/** Each page costs one SerpAPI search and returns up to 20 places. */
export async function searchGoogleMapsPage(query: string, start: number): Promise<{ places: MapsPlace[]; nextStart: number | null }> {
  const key = serpApiKey()
  if (!key) throw new Error('SERPAPI_API_KEY não configurada.')

  const url = new URL('https://serpapi.com/search.json')
  url.search = new URLSearchParams({
    engine: 'google_maps',
    type: 'search',
    q: query,
    start: String(start),
    hl: 'pt-br',
    gl: 'br',
    google_domain: 'google.com.br',
  }).toString()

  url.searchParams.set('api_key', key)
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(45_000) })
  const json = (await res.json().catch(() => ({}))) as SerpResponse
  if (json.error) {
    if (/hasn't returned any results/i.test(json.error)) return { places: [], nextStart: null }
    throw new Error(`SerpAPI: ${json.error.slice(0, 200)}`)
  }
  if (!res.ok) throw new Error(`SerpAPI ${res.status}`)

  const batch = json.local_results ?? (json.place_results ? [json.place_results] : [])
  const places = new Map<string, MapsPlace>()
  for (const raw of batch) {
    const place = toPlace(raw)
    if (place) places.set(place.placeId, place)
  }
  const nextUrl = json.serpapi_pagination?.next ? new URL(json.serpapi_pagination.next) : null
  const rawNextStart = nextUrl?.searchParams.get('start')
  const parsedNextStart = rawNextStart === null || rawNextStart === undefined ? null : Number(rawNextStart)
  const nextStart = parsedNextStart !== null && Number.isSafeInteger(parsedNextStart) && parsedNextStart > start ? parsedNextStart : null
  return { places: [...places.values()], nextStart }
}
