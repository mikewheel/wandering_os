import { makeApp } from '../lib/app.js'

makeApp(
  {},
  {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
)
