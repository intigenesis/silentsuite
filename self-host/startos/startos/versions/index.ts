import { VersionGraph } from '@start9labs/start-sdk'
import { current } from './current'
import { v0_5_20_beta_0 } from './v0_5_20_beta_0'

export const versionGraph = VersionGraph.of({
  current,
  other: [v0_5_20_beta_0],
})
