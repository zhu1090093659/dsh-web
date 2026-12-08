/** RFC 9727 API catalog, using the RFC 9264 linkset format. */
export default {
  linkset: [
    {
      anchor: 'https://dsh-market.com/api',
      'service-desc': [
        { href: 'https://dsh-market.com/openapi.json', type: 'application/json' },
      ],
      'service-doc': [
        { href: 'https://dsh-market.com/api-docs.html', type: 'text/html' },
      ],
      status: [
        { href: 'https://dsh-market.com/api/health', type: 'application/json' },
      ],
    },
  ],
}
