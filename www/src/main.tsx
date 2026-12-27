import { PlotlyProvider } from 'pltly'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { TooltipGroup } from 'tk-tooltip'
import 'uplot/dist/uPlot.min.css'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { consumeAuthReturn } from './lib/api'
import { installErrorOverlay } from './lib/errorOverlay'
import { installStaleAssetReload } from './lib/staleReload'

// Install vanilla-DOM error overlay first so it can catch errors thrown
// during the very first render. Opt-in via `?dbg` (URL-only, no
// localStorage stickiness). See `lib/errorOverlay.ts`.
installErrorOverlay()

// A long-lived tab (pinned, restored) can outlive a deploy and then ask
// for hashed assets that no longer exist. See `lib/staleReload.ts`.
installStaleAssetReload()

// A sign-in that came back refused (`?denied=`, `?error=`, `?sso=`): read and
// strip its markers before the app first reads the URL. See `lib/api.ts`.
const authReturn = consumeAuthReturn()

// Use plotly.js's tree-shakeable factory; includes scatter + fx + colorscale
// essentials by default. Avoids pulling in the `image` trace (and its
// `probe-image-size` → node `stream` dep, which vite can't resolve).
const loadPlotly = () =>
  import('plotly.js/factory').then(({ createPlotly }) => createPlotly())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <PlotlyProvider loader={loadPlotly} deferAutoMargin>
        <TooltipGroup>
          <App authReturn={authReturn} />
        </TooltipGroup>
      </PlotlyProvider>
    </ErrorBoundary>
  </StrictMode>,
)
