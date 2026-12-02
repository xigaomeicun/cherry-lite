import { createFileRoute, redirect } from '@tanstack/react-router'

import PaintingPage from '@renderer/pages/paintings/PaintingPage'
import { PAINTING_ENABLED } from '@shared/ai/paintingEnabled'

export const Route = createFileRoute('/app/paintings/')({
  beforeLoad: () => {
    if (!PAINTING_ENABLED) throw redirect({ to: '/app/launchpad', replace: true })
  },
  component: PaintingPage
})
