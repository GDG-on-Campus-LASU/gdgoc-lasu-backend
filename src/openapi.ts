/** OpenAPI description for the running API. Keep paths in sync with src/app.ts. */
export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'GDGOC LASU API',
    version: '1.0.0',
    description: 'Content API for the GDGOC LASU website. Admin routes accept either an allowlisted Google ID token or ADMIN_API_TOKEN as a Bearer token.',
  },
  servers: [{ url: '/', description: 'Current deployment' }],
  tags: [
    { name: 'Health' }, { name: 'Auth' }, { name: 'Team' },
    { name: 'Team submissions' }, { name: 'Tenure' }, { name: 'Events' },
    { name: 'Posts' }, { name: 'Uploads' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', description: 'Google ID token for an allowlisted lead, or ADMIN_API_TOKEN.' },
    },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'string' }, details: { type: 'array', items: { type: 'object' } } }, required: ['error'] },
      SubmissionAccepted: { type: 'object', properties: { submitted: { type: 'boolean', example: true } }, required: ['submitted'] },
      SubmissionInput: {
        type: 'object', required: ['name', 'role', 'category', 'email'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 160 }, role: { type: 'string', minLength: 1, maxLength: 160 },
          category: { type: 'string', enum: ['leads', 'technical', 'design', 'programs', 'outreach'] },
          email: { type: 'string', format: 'email', maxLength: 200 }, note: { type: 'string', maxLength: 1000 },
          photo: { type: 'string', format: 'binary', description: 'Optional image; same validation and 6 MB cap as /uploads.' },
          social_linkedin: { type: 'string', format: 'uri', maxLength: 500 }, social_github: { type: 'string', format: 'uri', maxLength: 500 },
          social_twitter: { type: 'string', format: 'uri', maxLength: 500 }, social_instagram: { type: 'string', format: 'uri', maxLength: 500 },
          social_website: { type: 'string', format: 'uri', maxLength: 500 }, hp_website: { type: 'string', description: 'Honeypot; a non-empty value receives a silent 201 and is not stored.' },
        },
      },
    },
  },
  paths: {
    '/health': { get: { tags: ['Health'], summary: 'Check service configuration and database reachability', responses: { '200': { description: 'Health status' }, '503': { description: 'Database unavailable or not configured' } } } },
    '/auth/me': { get: { tags: ['Auth'], summary: 'Return the authenticated admin identity', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Admin identity' }, '401': { description: 'Missing or invalid credential' }, '403': { description: 'Account is not allowlisted' }, '503': { description: 'Admin auth is not configured' } } } },
    '/team': {
      get: { tags: ['Team'], summary: 'List team members', parameters: [{ in: 'query', name: 'category', schema: { type: 'string', enum: ['leads', 'technical', 'design', 'programs', 'outreach'] } }, { in: 'query', name: 'tenure', schema: { type: 'string', description: 'current, all, or an academic session such as 2026/2027' } }], responses: { '200': { description: 'Team members' } } },
      post: { tags: ['Team'], summary: 'Create a team member', security: [{ bearerAuth: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '201': { description: 'Created member' }, '400': { description: 'Invalid input' }, '401': { description: 'Unauthorized' } } },
    },
    '/team/submissions': {
      post: { tags: ['Team submissions'], summary: 'Submit a team profile for review', description: 'Public endpoint, limited to 5 submissions per hour per IP. A pending submission for the same email returns 409. Successful submissions return no stored record.', requestBody: { required: true, content: { 'multipart/form-data': { schema: { $ref: '#/components/schemas/SubmissionInput' } } } }, responses: { '201': { description: 'Accepted, or honeypot tripped', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmissionAccepted' } } } }, '400': { description: 'Invalid fields or image', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '409': { description: 'Email already has a pending submission' }, '429': { description: 'Rate limit exceeded' }, '503': { description: 'Image storage unavailable' } } },
      get: { tags: ['Team submissions'], summary: 'List submissions for review', security: [{ bearerAuth: [] }], parameters: [{ in: 'query', name: 'status', schema: { type: 'string', enum: ['pending', 'approved', 'rejected', 'all'], default: 'pending' } }, { in: 'query', name: 'tenure', schema: { type: 'string', description: 'current, all, or an academic session' } }], responses: { '200': { description: 'Submission queue, including submitter email' }, '401': { description: 'Unauthorized' } } },
    },
    '/team/submissions/{id}': { get: { tags: ['Team submissions'], summary: 'Get a submission', security: [{ bearerAuth: [] }], parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Submission record' }, '404': { description: 'Submission not found' } } }, delete: { tags: ['Team submissions'], summary: 'Delete a submission and its photo', security: [{ bearerAuth: [] }], parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Deleted' }, '404': { description: 'Submission not found' } } } },
    '/team/submissions/{id}/approve': { post: { tags: ['Team submissions'], summary: 'Approve a submission and create or update its team member', security: [{ bearerAuth: [] }], parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { slug: { type: 'string' }, accent: { type: 'string' }, sortOrder: { type: 'integer' }, role: { type: 'string' } } } } } }, responses: { '200': { description: 'Created or updated member' }, '404': { description: 'Submission not found' }, '409': { description: 'Submission was already approved' } } } },
    '/team/submissions/{id}/reject': { post: { tags: ['Team submissions'], summary: 'Reject a submission and remove its photo', security: [{ bearerAuth: [] }], parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { reviewNote: { type: 'string' } } } } } }, responses: { '200': { description: 'Rejected' }, '404': { description: 'Submission not found' } } } },
    '/tenure': { get: { tags: ['Tenure'], summary: 'Get current and collection tenures', responses: { '200': { description: 'Tenure settings' } } }, patch: { tags: ['Tenure'], summary: 'Update tenure settings', security: [{ bearerAuth: [] }], requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '200': { description: 'Updated tenure' }, '401': { description: 'Unauthorized' } } } },
    '/events': { get: { tags: ['Events'], summary: 'List events', parameters: [{ in: 'query', name: 'view', schema: { type: 'string', enum: ['admin'] }, description: 'Admin view requires authentication' }], responses: { '200': { description: 'Events' } } }, post: { tags: ['Events'], summary: 'Create an event', security: [{ bearerAuth: [] }], requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '201': { description: 'Created event' }, '400': { description: 'Invalid input' } } } },
    '/posts': { get: { tags: ['Posts'], summary: 'List published posts', parameters: [{ in: 'query', name: 'includeDrafts', schema: { type: 'string', enum: ['1', 'true'] }, description: 'Requires admin auth' }], responses: { '200': { description: 'Posts and categories' }, '401': { description: 'Draft listing requires admin auth' } } }, post: { tags: ['Posts'], summary: 'Create a post', security: [{ bearerAuth: [] }], requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '201': { description: 'Created post' }, '400': { description: 'Invalid input' } } } },
    '/uploads': { get: { tags: ['Uploads'], summary: 'Get upload limits and supported formats', responses: { '200': { description: 'Upload configuration' } } }, post: { tags: ['Uploads'], summary: 'Upload an image', security: [{ bearerAuth: [] }], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' }, prefix: { type: 'string' } } } } } }, responses: { '201': { description: 'Uploaded image' }, '400': { description: 'Invalid image' }, '503': { description: 'Image storage unavailable' } } } },
  },
} as const;
