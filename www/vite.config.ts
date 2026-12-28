import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const allowedHosts = process.env.VITE_ALLOWED_HOSTS?.split(',') ?? []

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],

  server: {
    port: 5150,
    allowedHosts: ['host.docker.internal', ...allowedHosts],
  },

  // Ship sourcemaps to prod so minified stack frames map back to real
  // source. The `.map` files are only fetched when devtools is open.
  build: {
    sourcemap: true,
  },
})
