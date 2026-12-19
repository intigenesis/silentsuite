import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '0.5.26-beta:0',
  releaseNotes: {
    en_US: 'Updates SilentSuite to 0.5.26-beta.',
    es_ES: 'Actualiza SilentSuite a 0.5.26-beta.',
    de_DE: 'Aktualisiert SilentSuite auf 0.5.26-beta.',
    pl_PL: 'Aktualizuje SilentSuite do wersji 0.5.26-beta.',
    fr_FR: 'Met à jour SilentSuite vers la version 0.5.26-beta.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})
