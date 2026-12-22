export interface SentRequest {
  method: string
  path: string
  query: string
  headers: Headers
  body: unknown
}

export interface FakeAnthropic {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
  /** Every request received, in order. */
  requests: SentRequest[]
  /** The requests received on one path. */
  to(path: string): SentRequest[]
  /** Change these between requests to change how the fake answers. */
  state: {
    /** Status of the token exchange. Anthropic refuses an exchange with 401, whatever the reason. */
    exchangeStatus: number
    /** Status of the model list. 403 is an access token whose scope does not cover it. */
    modelsStatus: number
    /** Lifetime in seconds of the access tokens the exchange mints. */
    expiresIn: number
  }
}

const json = (body: unknown, status: number, requestId: string): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'request-id': requestId,
      'anthropic-organization-id': '00000000-0000-4000-8000-000000000000',
      'anthropic-workspace-id': 'wrkspc_test',
    },
  })

/**
 * A stand-in for api.anthropic.com that serves the token exchange, the model
 * list and the Messages API. Each exchange mints a new access token
 * (`access-token-1`, `access-token-2`, …).
 */
export function fakeAnthropic(initial: Partial<FakeAnthropic['state']> = {}): FakeAnthropic {
  const requests: SentRequest[] = []
  const state = { exchangeStatus: 200, modelsStatus: 200, expiresIn: 600, ...initial }
  let minted = 0

  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin !== 'https://api.anthropic.com') throw new Error(`unexpected host ${url.origin}`)
    requests.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.search,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })

    switch (url.pathname) {
      case '/v1/oauth/token':
        if (state.exchangeStatus !== 200) {
          return json(
            { error: 'invalid_grant', error_description: 'Authentication failed' },
            state.exchangeStatus,
            'req_exchange',
          )
        }
        minted += 1
        return json(
          { access_token: `access-token-${minted}`, token_type: 'Bearer', expires_in: state.expiresIn },
          200,
          'req_exchange',
        )
      case '/v1/models':
        if (state.modelsStatus !== 200) {
          return json(
            { type: 'error', error: { type: 'permission_error', message: 'not allowed' } },
            state.modelsStatus,
            'req_models',
          )
        }
        return json(
          {
            data: [
              {
                type: 'model',
                id: 'claude-sonnet-5',
                display_name: 'Claude Sonnet 5',
                created_at: '2026-01-01T00:00:00Z',
              },
            ],
            has_more: false,
            first_id: 'claude-sonnet-5',
            last_id: 'claude-sonnet-5',
          },
          200,
          'req_models',
        )
      case '/v1/messages':
        return json(
          {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5',
            content: [{ type: 'text', text: 'A grounded reply.' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
          200,
          'req_messages',
        )
      default:
        return json({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }, 404, 'req_unknown')
    }
  }

  return {
    fetch: fetchFn,
    requests,
    to: (path) => requests.filter((request) => request.path === path),
    state,
  }
}
