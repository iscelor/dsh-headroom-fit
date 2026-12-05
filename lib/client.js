window.__ModuleLoader__.load({
  id: 'dsh-headroom-fit',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var React = require('react')
    var h = React.createElement

    var URL_ = '/dsh-headroom-fit/report'

    var STATE = {
      injected: ['已应用', 'rgba(40,160,90,.18)', '#1f9d55'],
      pending: ['待应用', 'rgba(220,160,40,.18)', '#b7791f'],
      'no-effect': ['无需改', 'rgba(127,127,127,.16)', 'inherit'],
      off: ['未勾选', 'rgba(127,127,127,.10)', 'inherit'],
      invalid: ['不可用', 'rgba(220,60,60,.18)', '#c53030'],
      unknown: ['未知', 'rgba(220,160,40,.18)', '#b7791f'],
    }

    var num = (n) => (n === null || n === undefined ? '—' : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','))
    var pct = (p) => (p === null || p === undefined ? '—' : (p * 100).toFixed(1) + '%')

    var td = { padding: '8px 10px', borderBottom: '1px solid rgba(127,127,127,.16)', verticalAlign: 'top' }
    var th = { textAlign: 'left', padding: '8px 10px', borderBottom: '1px solid rgba(127,127,127,.35)', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' }
    var mono = { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }
    var hint = { fontSize: 11, opacity: 0.6, display: 'block', marginTop: 2 }

    function Tag(p) {
      var s = STATE[p.s] || STATE.unknown
      return h('span', { style: { display: 'inline-block', padding: '1px 7px', borderRadius: 999, fontSize: 11, background: s[1], color: s[2] } }, s[0])
    }

    function Panel() {
      var st = React.useState(null)
      var data = st[0], setData = st[1]
      var er = React.useState(null)
      var err = er[0], setErr = er[1]

      var load = React.useCallback(function () {
        return fetch(URL_, { headers: { accept: 'application/json' } })
          .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
          .then(function (d) { setData(d); setErr(null) })
          .catch(function (e) { setErr(String(e.message || e)) })
      }, [])

      React.useEffect(function () {
        load()
        var t = setInterval(load, 30000)
        return function () { clearInterval(t) }
      }, [load])

      var toggle = function (key, on) {
        fetch(URL_, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: key, selected: on }),
        }).then(function (r) {
          return r.json().then(function (d) {
            if (d.rows) setData(d)
            if (!r.ok) throw new Error(d.message || 'HTTP ' + r.status)
            setErr(null)
          })
        }).catch(function (e) { setErr('保存失败：' + (e.message || e)) })
      }

      var rows = (data && data.rows) || []
      var applied = (data && data.applied) || []

      return h('section', { style: { padding: '16px 8px', maxWidth: 1100 } },
        h('h2', { style: { margin: 0, fontSize: 17 } }, '压缩余量'),
        h('p', { style: { margin: '6px 0 14px', fontSize: 12.5, opacity: 0.75, lineHeight: 1.7 } },
          '勾选要处理的模型。本地模型默认勾选，云端默认不勾。表格给出估算值，「已应用」表示会话引擎已收到策略。'),
        err && h('div', { style: { margin: '10px 0', padding: '8px 10px', borderRadius: 6, background: 'rgba(220,60,60,.12)', fontSize: 12 } }, err),
        data && data.error && h('div', { style: { margin: '10px 0', padding: '8px 10px', borderRadius: 6, background: 'rgba(220,160,40,.15)', fontSize: 12 } }, data.error),
        data && !data.enabled && h('p', null, '压缩余量适配已停用。'),
        !data && h('p', { style: { fontSize: 12, opacity: 0.6 } }, '加载中…'),
        data && rows.length > 0 && h('div', { style: { overflowX: 'auto' } },
          h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 } },
            h('thead', null, h('tr', null,
              h('th', { style: Object.assign({}, th, { width: 30 }) }, ''),
              h('th', th, '模型'), h('th', th, '上下文'), h('th', th, '输出预留'),
              h('th', th, '余量'), h('th', th, '触发阈值'), h('th', th, '状态'))),
            h('tbody', null, rows.map(function (r) {
              var key = r.provider + '/' + r.model
              var can = data.enabled && r.status !== 'unknown' && r.status !== 'invalid'
              var targets = r.appliedTo || []
              var tag = !data.enabled ? 'off' : targets.length ? 'injected' : r.status === 'injected' ? 'pending' : r.status
              return h('tr', { key: key },
                h('td', { style: Object.assign({}, td, { width: 30 }) },
                  h('input', {
                    type: 'checkbox',
                    checked: r.selected === true,
                    disabled: !can,
                    onChange: function (e) { toggle(key, e.target.checked) },
                    style: { cursor: can ? 'pointer' : 'not-allowed' },
                  })),
                h('td', td,
                  h('div', null, r.modelName || r.model),
                  h('code', { style: Object.assign({}, mono, { fontSize: 11, opacity: 0.65 }) }, key),
                  h('span', { style: hint }, r.local ? '本地' : '云端')),
                h('td', td, h('span', { style: mono }, num(r.window))),
                h('td', td, h('span', { style: mono }, num(r.output))),
                h('td', td, h('span', { style: mono }, num(r.headroom))),
                h('td', td, h('span', { style: mono }, num(r.threshold)), h('span', { style: hint }, pct(r.percent))),
                h('td', td, h(Tag, { s: tag }), targets.map(function (target, i) {
                  var backend = target.backend === 'live-compact' ? 'Live Compact' : '原版压缩'
                  var scope = target.scope === 'host' ? '宿主层' : target.preset
                  return h('span', { key: i, style: hint }, scope + ' · ' + backend + ' · 阈值 ' + num(target.threshold))
                })))
            })))),
        applied.length > 0 && h('p', { style: { marginTop: 14, fontSize: 11.5, opacity: 0.65, lineHeight: 1.7 } },
          '已检查会话预设 ' + applied.join('、') + '。'))
    }

    var inject = ['slots']

    function apply(ctx) {
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section', id: 'dsh-headroom-fit', order: 140,
            label: function () { return '压缩余量' },
            inject: function () { return {} },
          }, Panel)
        })
      } catch (e) {
        try { console.error('[dsh-headroom-fit] 注册失败:', e) } catch (_) {}
      }
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
