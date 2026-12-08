/** OpenAPI 3.1.0 description, assembled from API_ROUTES. */
import { API_ROUTES } from './api-surface.js'

const paths = {}
for (const route of API_ROUTES) {
  const entry = paths[route.path] ?? (paths[route.path] = {})
  entry[route.method.toLowerCase()] = { summary: route.summary, ...route.operation }
}

export default {
  openapi: '3.1.0',
  info: {
    title: 'DSH Web UI Marketplace API',
    version: '1.0.0',
    description: 'Edge API of dsh-market.com: vote counts, device-gated likes, Turnstile challenges and skin asset delivery for the DSH Web UI marketplace.',
  },
  servers: [{ url: 'https://dsh-market.com' }],
  paths,
}
