window.__ModuleLoader__.load({
  id: "dsh-headroom-fit",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");

    var ENDPOINT = "/dsh-headroom-fit/report";

    var S = {
      page: { padding: "16px 8px", maxWidth: 1180 },
      h2: { margin: 0, fontSize: 18 },
      desc: { margin: "4px 0 0", fontSize: 12, opacity: 0.7, lineHeight: 1.6 },
      bar: { display: "flex", alignItems: "center", gap: 10, margin: "16px 0 10px", flexWrap: "wrap" },
      btn: { padding: "4px 12px", fontSize: 12, cursor: "pointer", borderRadius: 6, border: "1px solid rgba(127,127,127,.35)", background: "transparent", color: "inherit" },
      hint: { fontSize: 12, opacity: 0.65 },
      err: { margin: "12px 0", padding: "10px 12px", borderRadius: 6, background: "rgba(220,60,60,.12)", fontSize: 12.5, lineHeight: 1.7 },
      table: { width: "100%", borderCollapse: "collapse", fontSize: 12.5 },
      th: { textAlign: "left", padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,.35)", fontWeight: 600, whiteSpace: "nowrap", fontSize: 12 },
      td: { padding: "9px 10px", borderBottom: "1px solid rgba(127,127,127,.16)", verticalAlign: "top" },
      mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 12, whiteSpace: "nowrap" },
      src: { fontSize: 10.5, opacity: 0.6, display: "block", marginTop: 2 },
      tag: { display: "inline-block", padding: "1px 7px", borderRadius: 999, fontSize: 11, whiteSpace: "nowrap" },
      reason: { fontSize: 11.5, opacity: 0.75, lineHeight: 1.6, minWidth: 150 },
    };

    function fmt(n) {
      if (n === null || n === undefined) return "—";
      return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }

    function pct(p) {
      if (p === null || p === undefined) return "—";
      return (p * 100).toFixed(1) + "%";
    }

    var SOURCE_LABEL = {
      adapter: "适配器",
      envelope: "请求头",
      unset: "未配置",
      derived: "推导",
      default: "DSH 默认",
      unavailable: "不可用",
    };

    var STATUS_META = {
      injected: { text: "注入", bg: "rgba(40,160,90,.18)", fg: "#1f9d55" },
      "no-effect": { text: "勾选但无需改", bg: "rgba(127,127,127,.16)", fg: "inherit" },
      off: { text: "未勾选", bg: "rgba(127,127,127,.10)", fg: "inherit" },
      invalid: { text: "不可用", bg: "rgba(220,60,60,.16)", fg: "#c53030" },
      unknown: { text: "未知", bg: "rgba(220,160,40,.18)", fg: "#b7791f" },
    };

    function Source(props) {
      return React.createElement("span", { style: S.src }, props.children);
    }

    function StatusTag(props) {
      var meta = STATUS_META[props.status] || STATUS_META.unknown;
      return React.createElement(
        "span",
        { style: Object.assign({}, S.tag, { background: meta.bg, color: meta.fg }) },
        meta.text
      );
    }

    function useReport() {
      var state = React.useState({ status: "loading", data: null, error: null });
      var value = state[0];
      var set = state[1];

      var load = React.useCallback(function () {
        set(function (cur) {
          return { status: cur.data ? "refreshing" : "loading", data: cur.data, error: null };
        });
        fetch(ENDPOINT, { method: "GET", headers: { accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            set({ status: "ready", data: data, error: null });
          })
          .catch(function (error) {
            set(function (cur) {
              return { status: "error", data: cur.data, error: String(error && error.message ? error.message : error) };
            });
          });
      }, []);

      React.useEffect(function () {
        load();
        var timer = setInterval(load, 30000);
        return function () {
          clearInterval(timer);
        };
      }, [load]);

      // 提交单条勾选。乐观更新本地状态，失败则回滚并显示错误。
      var toggle = React.useCallback(function (key, selected) {
        set(function (cur) {
          if (!cur.data) return cur;
          return {
            status: cur.status,
            error: null,
            data: Object.assign({}, cur.data, {
              selection: Object.assign({}, cur.data.selection, defineOne(key, selected)),
              rows: (cur.data.rows || []).map(function (r) {
                return (r.provider + "/" + r.model) === key ? Object.assign({}, r, { selected: selected }) : r;
              }),
            }),
          };
        });
        fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ key: key, selected: selected }),
        })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function () {
            // 服务端会重算，拉一次拿到真实结果（阈值、状态都会变）。
            load();
          })
          .catch(function (error) {
            set(function (cur) {
              return {
                status: "error",
                data: cur.data,
                error: "保存勾选失败：" + String(error && error.message ? error.message : error),
              };
            });
            load();
          });
      }, [load]);

      return { value: value, load: load, toggle: toggle };
    }

    function defineOne(key, value) {
      var out = {};
      out[key] = value;
      return out;
    }

    function Panel() {
      var report = useReport();
      var value = report.value;
      var data = value.data;

      var rows = (data && data.rows) || [];
      var applied = (data && data.applied) || [];
      var params = (data && data.parameters) || {};

      var head = React.createElement(
        "div",
        null,
        React.createElement("h2", { style: S.h2 }, "压缩余量 (headroom)"),
        React.createElement(
          "p",
          { style: S.desc },
          "按每条路由的真实模型能力推导压缩余量。窗口与输出预留从模型适配器读取，比例取自预设里现存的 compaction-basic 配置；没有写死任何模型数值。",
          React.createElement("br"),
          "阈值 = floor(min(窗口 × 比例, 窗口 − 输出预留 − 余量))。"
        )
      );

      var controls = React.createElement(
        "div",
        { style: S.bar },
        React.createElement("button", { type: "button", style: S.btn, onClick: report.load }, value.status === "refreshing" ? "刷新中…" : "刷新"),
        React.createElement(
          "span",
          { style: S.hint },
          data && data.scannedAt ? "扫描于 " + data.scannedAt.replace("T", " ").slice(0, 19) + " (UTC)" : "尚未扫描"
        ),
        React.createElement(
          "span",
          { style: S.hint },
          "比例 " + (params.thresholdRatio === undefined ? "—" : params.thresholdRatio) +
          " · 默认余量 " + fmt(params.defaultHeadroom) +
          " · 摘要上限 " + fmt(params.defaultMaxTokens)
        )
      );

      var messages = [];
      if (value.error) {
        messages.push(React.createElement("div", { key: "fetch", style: S.err }, "读取面板数据失败：" + value.error));
      }
      if (data && data.error) {
        messages.push(React.createElement("div", { key: "host", style: S.err }, "插件报告：" + data.error));
      }
      if (value.status === "loading" && !data) {
        messages.push(React.createElement("div", { key: "load", style: S.hint }, "正在读取模型能力…"));
      }

      var header = React.createElement(
        "tr",
        null,
        React.createElement("th", { style: Object.assign({}, S.th, { width: 28 }) }, ""),
        React.createElement("th", { style: S.th }, "模型"),
        React.createElement("th", { style: S.th }, "上下文"),
        React.createElement("th", { style: S.th }, "maxtoken"),
        React.createElement("th", { style: S.th }, "headroom"),
        React.createElement("th", { style: S.th }, "触发阈值"),
        React.createElement("th", { style: S.th }, "状态"),
        React.createElement("th", { style: S.th }, "判据")
      );

      var body = rows.map(function (row, index) {
        var key = row.provider + "/" + row.model;
        var selectable = row.status !== "unknown" && row.status !== "invalid";
        return React.createElement(
          "tr",
          { key: key + "-" + index },
          React.createElement(
            "td",
            { style: Object.assign({}, S.td, { width: 28, paddingRight: 0 }) },
            React.createElement("input", {
              type: "checkbox",
              checked: row.selected === true,
              disabled: !selectable,
              title: selectable
                ? (row.selected ? "已勾选：处理这条路由" : "未勾选：保持 DSH 默认")
                : "这条路由缺少必要信息，无法处理",
              onChange: function (e) { report.toggle(key, e.target.checked); },
              style: { cursor: selectable ? "pointer" : "not-allowed" },
            })
          ),
          React.createElement(
            "td",
            { style: S.td },
            React.createElement("div", { style: { fontSize: 12.5 } }, row.modelName || row.model),
            React.createElement("code", { style: Object.assign({}, S.mono, { fontSize: 11, opacity: 0.7 }) }, key),
            React.createElement(Source, null, row.isLocal ? "本地" : "云端")
          ),
          React.createElement(
            "td",
            { style: S.td },
            React.createElement("span", { style: S.mono }, fmt(row.contextWindow)),
            React.createElement(Source, null, SOURCE_LABEL[row.contextSource] || row.contextSource)
          ),
          React.createElement(
            "td",
            { style: S.td },
            React.createElement("span", { style: S.mono }, fmt(row.output)),
            React.createElement(Source, null, SOURCE_LABEL[row.outputSource] || row.outputSource)
          ),
          React.createElement(
            "td",
            { style: S.td },
            React.createElement("span", { style: S.mono }, fmt(row.headroom)),
            React.createElement(Source, null, SOURCE_LABEL[row.headroomSource] || row.headroomSource)
          ),
          React.createElement(
            "td",
            { style: S.td },
            React.createElement("span", { style: S.mono }, fmt(row.threshold)),
            React.createElement(Source, null, pct(row.percent))
          ),
          React.createElement("td", { style: S.td }, React.createElement(StatusTag, { status: row.status })),
          React.createElement("td", { style: Object.assign({}, S.td, S.reason) }, row.reason || "—")
        );
      });

      var table = rows.length === 0
        ? null
        : React.createElement(
            "div",
            { style: { overflowX: "auto", marginTop: 4 } },
            React.createElement("table", { style: S.table }, React.createElement("thead", null, header), React.createElement("tbody", null, body))
          );

      var appliedLine = applied.length === 0
        ? null
        : React.createElement(
            "p",
            { style: Object.assign({}, S.hint, { marginTop: 14 }) },
            "已就地改写：" +
              applied
                .map(function (p) {
                  return p.preset + "（后端 " + p.backend + "，注入 " + p.injected + " 条策略）";
                })
                .join("、") +
              "。不生成新预设，照常选择你自己的预设即可生效。"
          );

      var notes = React.createElement(
        "p",
        { style: Object.assign({}, S.hint, { marginTop: 10, lineHeight: 1.8 }) },
        "「未配置」表示适配器没有为该路由声明输出预留，与 DSH 压缩逻辑同源，不是缺省猜测。",
        React.createElement("br"),
        "改动模型配置或预设后，本面板会自动重算；已打开的会话保留其启动时的预设版本，新会话才使用新值。"
      );

      return React.createElement(
        "section",
        { style: S.page },
        head,
        controls,
        messages,
        table,
        appliedLine,
        notes
      );
    }

    var inject = ["slots"];

    function apply(ctx) {
      // 与 dsh-windows-mcp / dsh-inject 同样的写法：直接调 slots.inject，
      // 不额外套 ctx.effect —— 多一层包装会让注册落在错误的 fiber 上。
      // 注册失败必须吞掉，否则会拖垮整个设置页的渲染。
      try {
        ctx.slots.inject("settings.section", function () {
          return ctx.slots.register(
            {
              name: "settings.section",
              id: "dsh-headroom-fit",
              order: 140,
              label: function () { return "压缩余量"; },
              inject: function () { return {}; },
            },
            Panel
          );
        });
      } catch (error) {
        try {
          console.error("[dsh-headroom-fit] settings section registration failed:", error);
        } catch (ignored) {
          /* nothing to do */
        }
      }
    }

    exports.apply = apply;
    exports.inject = inject;

    return module.exports;
  }
});
