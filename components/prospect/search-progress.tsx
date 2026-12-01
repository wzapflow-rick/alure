'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

export function SearchProgress({ done, total, found }: { done: number; total: number; found: number }) {
  const router = useRouter()

  useEffect(() => {
    const timer = setInterval(() => router.refresh(), 8000)
    return () => clearInterval(timer)
  }, [router])

  return (
    <p className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm text-muted-foreground" aria-live="polite">
      Busca em andamento no fundo: {done} de {total} combinações concluídas · {found} estabelecimentos encontrados até agora. Esta tela atualiza sozinha.
    </p>
  )
}
