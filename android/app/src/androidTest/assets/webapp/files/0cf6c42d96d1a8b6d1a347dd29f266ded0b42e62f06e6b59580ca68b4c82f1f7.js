// Plays the probe document's side of the host protocol in SyncProbeRuntimeTest. The
// row's session, which the host hands over on adoption, says what to do next:
// "fixture-probe-report" reports fixed counts at once; any other session holds the
// run open until the host ends it.
(function () {
  'use strict'

  var channel = window.silentsuiteProbe
  var match = /^#t=([A-Za-z0-9_-]{43})$/.exec(location.hash)
  history.replaceState(null, '', location.pathname)
  window.fixtureSyncProbe = { channel: !!channel, token: !!match }
  if (!channel || !match) return

  var adopted = false
  channel.addEventListener('message', function (event) {
    if (adopted) return
    adopted = true
    var reply = JSON.parse(event.data)
    if (!reply.ok || reply.session !== 'fixture-probe-report') return
    // The cursor counts the runs that came before, so a test sees the host hand back its own cursors.
    var runs = Number((reply.cursors['fixture-collection'] || 'run-0').slice(4)) + 1
    channel.postMessage(JSON.stringify({ v: 1, op: 'report', result: {
      code: 'ok',
      wallMs: 5,
      types: {
        calendar: { collections: 1, items: 2, bytes: 300, parseFailures: 0 },
        contacts: { collections: 1, items: 1, bytes: 100, parseFailures: 1 },
        tasks: { collections: 0, items: 0, bytes: 0, parseFailures: 0 },
      },
      cursors: { 'fixture-collection': 'run-' + runs },
    } }))
  })
  channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token: match[1] }))
})()
