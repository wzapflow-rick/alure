import { after, NextResponse, type NextRequest } from 'next/server'
import { isCronAuthorized } from '@/lib/cron-auth'
import { runBroadcastTick } from '@/lib/broadcast/engine'
import { runProspectSearchTick } from '@/lib/prospect/worker'

export const maxDuration = 210

/**
 * Called by cron-job.org. Each call sends a few messages and processes a page of queued prospect searches.
 * Pass `&wait=1` to run inline.
 */
export async function GET(request: NextRequest) {
  if (!isCronAuthorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })

  if (request.nextUrl.searchParams.get('wait') === '1') {
    const [broadcast, prospectSearch] = await Promise.all([runBroadcastTick(), runProspectSearchTick()])
    return NextResponse.json({ ...broadcast, prospectSearch })
  }

  after(async () => {
    try {
      const [broadcast, prospectSearch] = await Promise.all([runBroadcastTick(), runProspectSearchTick()])
      if (broadcast.sent || broadcast.failed || broadcast.skipped || prospectSearch.pages) {
        console.log('[disparos] tick', JSON.stringify({ broadcast, prospectSearch }))
      }
    } catch (err) {
      console.error('[disparos] tick failed', (err as Error).message)
    }
  })

  return NextResponse.json({ accepted: true }, { status: 202 })
}
