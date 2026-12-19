import { setupManifest } from '@start9labs/start-sdk'
import { long, short } from './i18n'

// Released SilentSuite images, pinned by tag and multi-arch index digest. The tag
// must equal `v<upstream version>` from versions/current.ts; see UPDATING.md.
export const serverImage =
  'ghcr.io/silentsuite-io/silentsuite-server:v0.5.26-beta@sha256:7feaaae98cfea326ac9c7dc417d87671aeeddeed53ed3e0fbe5c5990ae06e0c9'
export const webImage =
  'ghcr.io/silentsuite-io/silentsuite-web-selfhost:v0.5.26-beta@sha256:ad1bfe6c08a6b2d54f7162ac38eaf828b3c5d066ea488a94bd3a82ce2e755a53'
export const postgresImage =
  'postgres:16.16-alpine@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e'
export const routerImage =
  'nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03'

export const manifest = setupManifest({
  id: 'silentsuite',
  title: 'SilentSuite',
  license: 'AGPL-3.0-only',
  packageRepo: 'https://github.com/silentsuite-io/silentsuite',
  upstreamRepo: 'https://github.com/silentsuite-io/silentsuite',
  marketingUrl: 'https://silentsuite.io',
  donationUrl: null,
  description: { short, long },
  volumes: ['startos', 'server', 'config', 'db'],
  images: {
    server: {
      source: { dockerTag: serverImage },
      arch: ['x86_64', 'aarch64'],
    },
    web: {
      source: { dockerTag: webImage },
      arch: ['x86_64', 'aarch64'],
    },
    postgres: {
      source: { dockerTag: postgresImage },
      arch: ['x86_64', 'aarch64'],
    },
    router: {
      source: { dockerTag: routerImage },
      arch: ['x86_64', 'aarch64'],
    },
  },
  hardwareRequirements: {
    ram: 1024 ** 3,
  },
})
