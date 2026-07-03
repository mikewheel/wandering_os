import { describe, expect, it } from 'vitest'
import { graphConfigFromEnv } from '../src/index.js'

describe('graphConfigFromEnv (D-3, PRD §16.2)', () => {
  it('defaults to aura mode with sensible fallbacks', () => {
    const config = graphConfigFromEnv({
      WOS_GRAPH_URI: 'neo4j+s://abc.databases.neo4j.io',
      WOS_GRAPH_PASSWORD: 'pw',
    })
    expect(config).toMatchObject({ mode: 'aura', user: 'neo4j', password: 'pw' })
  })

  it('neptune mode reads the HTTPS endpoint + region', () => {
    const config = graphConfigFromEnv({
      WOS_GRAPH_MODE: 'neptune',
      WOS_NEPTUNE_ENDPOINT: 'https://cluster.us-east-1.neptune.amazonaws.com:8182',
      AWS_REGION: 'us-east-1',
    })
    expect(config).toMatchObject({ mode: 'neptune', region: 'us-east-1' })
  })

  it('fails actionably when the endpoint is missing or the mode is unknown', () => {
    expect(() => graphConfigFromEnv({})).toThrow(/WOS_GRAPH_URI/)
    expect(() => graphConfigFromEnv({ WOS_GRAPH_MODE: 'neptune' })).toThrow(/WOS_NEPTUNE_ENDPOINT/)
    expect(() => graphConfigFromEnv({ WOS_GRAPH_MODE: 'tinkerpop' })).toThrow(/WOS_GRAPH_MODE/)
  })
})
