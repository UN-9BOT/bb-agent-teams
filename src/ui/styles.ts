export const panelStyles = `
.at-panel{--at-bg:var(--background,#fff);--at-fg:var(--foreground,#202124);--at-muted:var(--muted-foreground,#666);--at-border:var(--border,#d4d7dc);--at-accent:var(--accent,#e8eefc);--at-primary:var(--primary,#315fca);--at-danger:var(--destructive,#b42318);box-sizing:border-box;color:var(--at-fg);background:var(--at-bg);font:inherit;font-size:14px;line-height:1.35;min-width:0;min-height:100%;padding:8px}
.at-panel *{box-sizing:border-box}
.at-panel [hidden]{display:none!important}
.at-panel h1,.at-panel h2,.at-panel h3,.at-panel h4,.at-panel h5{line-height:1.25;margin:0 0 4px}
.at-panel h1{font-size:16px}
.at-panel h2{font-size:15px;overflow-wrap:anywhere}
.at-panel h3{font-size:14px;overflow-wrap:anywhere}
.at-panel h4{font-size:13px}
.at-panel p{margin:3px 0}
.at-panel button,.at-panel input,.at-panel textarea,.at-panel select{font:inherit;color:inherit}
.at-panel button{cursor:pointer;background:var(--at-bg);border:1px solid var(--at-border);border-radius:6px;padding:3px 8px;min-height:28px;max-width:100%;overflow-wrap:anywhere}
.at-panel button:hover:not(:disabled){background:var(--at-accent)}
.at-panel button:disabled{opacity:.55;cursor:not-allowed}
.at-panel button:focus-visible,.at-panel input:focus-visible,.at-panel textarea:focus-visible,.at-panel select:focus-visible,.at-panel a:focus-visible,.at-panel summary:focus-visible,.at-panel [tabindex]:focus-visible{outline:2px solid var(--ring,var(--at-primary));outline-offset:2px}
.at-panel .at-header{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--at-border);padding-bottom:6px;margin-bottom:8px}
.at-panel .at-header h1{margin:0 auto 0 0}
.at-panel .at-tabs,.at-panel .at-lifecycle{display:flex;gap:4px;flex-wrap:wrap}
.at-panel .at-refresh-slot{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:16px}
.at-panel .at-refresh-error{font-size:12px;color:var(--at-danger);margin:2px 0 6px}
.at-panel .at-refresh-spinner{display:block;width:14px;height:14px;animation:at-refresh-spin .8s linear infinite}
.at-panel .at-visually-hidden{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@keyframes at-refresh-spin{to{transform:rotate(360deg)}}
.at-panel .at-tabs button[aria-pressed=true],.at-panel [aria-pressed=true]{border-color:var(--at-primary);box-shadow:inset 0 0 0 1px var(--at-primary)}
.at-panel .at-button,.at-panel .at-primary{background:var(--at-primary);color:var(--primary-foreground,#fff);border-color:var(--at-primary)}
.at-panel .at-danger{color:var(--at-danger);border-color:var(--at-danger)}
.at-panel .at-overview,.at-panel .at-team-main{min-width:0}
.at-panel .at-team-list{display:flex;gap:6px;overflow:auto;padding:4px 4px 7px}
.at-panel .at-team-list button{display:grid;align-content:space-between;gap:2px;flex:0 0 180px;min-width:0;text-align:left;font-size:13px;padding:4px 7px}
.at-panel .at-team-list button > span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.at-panel .at-team-list small,.at-panel small{color:var(--at-muted);font-size:12px}
.at-panel .at-team-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:4px 0 6px}
.at-panel .at-team-heading > div{min-width:0}
.at-panel .at-team-heading p{color:var(--at-muted)}
.at-panel .at-lifecycle{margin:3px 0 8px}
.at-panel .at-workspace{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px;min-width:0}
.at-panel .at-workarea{flex:3 1 420px;min-width:0}
.at-panel .at-graph-section{min-width:0}
.at-panel .at-graph-scroll{overflow:auto;max-width:100%;min-height:156px;max-height:58vh;border:1px solid var(--at-border);border-radius:8px;background:var(--at-bg)}
.at-panel .at-graph-canvas{position:relative;min-width:100%;min-height:100%}
.at-panel .at-graph-links{position:absolute;inset:0;overflow:visible;pointer-events:none}
.at-panel .at-graph-edge{pointer-events:stroke;cursor:pointer;transition:stroke-width .12s ease}
.at-panel .at-task-node{position:absolute;display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;overflow:hidden;padding:5px 7px;background:var(--card,var(--at-bg))}
.at-panel .at-task-node[aria-pressed=true]{background:color-mix(in srgb,var(--ring,var(--at-primary)) 32%,var(--at-bg));border-color:color-mix(in srgb,var(--ring,var(--at-primary)) 70%,var(--at-fg));box-shadow:inset 4px 0 color-mix(in srgb,var(--ring,var(--at-primary)) 70%,var(--at-fg))}
.at-panel .at-task-node[data-selected-member-match=false]:not([aria-pressed=true]):not([data-dependency-direction]){opacity:.6}
.at-panel .at-node-name{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;font-size:13px;line-height:1.2;max-width:100%;overflow:hidden;overflow-wrap:anywhere}
.at-panel .at-node-assignee,.at-panel .at-node-meta,.at-panel .at-node-wait{font-size:12px;line-height:1.2;color:var(--at-muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.at-panel .at-node-meta{display:flex;align-items:center;gap:0 6px;flex-wrap:wrap;width:100%}
.at-panel .at-node-wait{font-size:11px}
.at-panel .at-node-wait[data-wait-tone=error]{color:var(--at-danger)}
.at-panel .at-status-badge{display:inline-flex;align-items:baseline;gap:3px;max-width:100%;border-radius:4px;padding:1px 5px;font-size:12px;font-weight:500;line-height:1.2;white-space:nowrap;vertical-align:middle}
.at-panel .at-status-icon{font-weight:700}
.at-panel .at-member-name{font-weight:700;border-bottom:2px solid transparent}
.at-panel .at-node-timestamp{color:var(--at-muted);font-size:11px;font-variant-numeric:tabular-nums}
.at-panel .at-gate-node{border-style:dashed}
.at-panel .at-task-list{list-style:none;padding:0;margin:6px 0;display:grid;grid-template-columns:minmax(0,1fr);gap:4px}
.at-panel .at-task-list li{min-width:0}
.at-panel .at-task-list button{display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%;min-width:0;text-align:left;font-size:13px}
.at-panel .at-task-list button > span:first-child{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere}
.at-panel .at-task-list .at-status-badge{flex:none}
.at-panel .at-task-list small{opacity:.8;white-space:normal}
.at-panel .at-roster ul,.at-panel .at-journal ol,.at-panel .at-decisions ul{list-style:none;padding:0;margin:6px 0}
.at-panel .at-roster-header{background:color-mix(in srgb,var(--at-fg) 4%,var(--at-bg));display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 8px;border-bottom:1px solid var(--at-border)}
.at-panel .at-roster-header h2{margin:0;font-size:14px}
.at-panel .at-roster-total{color:var(--at-muted);font-size:12px;font-variant-numeric:tabular-nums}
.at-panel .at-roster ul{display:grid;grid-template-columns:minmax(0,1fr);gap:0;margin:0}
.at-panel .at-roster li{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:2px 6px;padding:4px 8px;border-bottom:1px solid var(--at-border);min-width:0}
.at-panel .at-roster li:last-child{border-bottom:0}
.at-panel .at-roster-select{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:2px 6px;min-width:0;width:100%;min-height:28px;padding:2px 4px;border:0;border-radius:4px;background:transparent;text-align:left}
.at-panel .at-roster-select:hover:not(:disabled){background:color-mix(in srgb,var(--at-primary) 8%,var(--at-bg))}
.at-panel .at-roster-select[aria-pressed=true]{background:color-mix(in srgb,var(--at-primary) 12%,var(--at-bg));border:0;box-shadow:inset 3px 0 var(--at-primary)}
.at-panel .at-roster-identity{min-width:0;overflow-wrap:anywhere;font-size:13px}
.at-panel .at-roster-role{color:var(--at-muted)}
.at-panel .at-roster-state{display:flex;align-items:center;justify-content:flex-end;gap:6px;font-size:12px;white-space:nowrap}
.at-panel .at-roster-count{font-size:12px;font-variant-numeric:tabular-nums}
.at-panel .at-roster-task{grid-column:1 / -1;color:var(--at-muted);font-size:12px;overflow-wrap:anywhere}
.at-panel .at-roster-thread,.at-panel .at-roster-no-thread{grid-column:2;grid-row:1 / span 2;align-self:center;white-space:nowrap}
.at-panel .at-roster-no-thread{color:var(--at-muted);font-size:12px}
.at-panel .at-inspector{flex:1 1 250px;min-width:250px;max-height:calc(100vh - 112px);overflow:auto;border:1px solid var(--at-border);border-radius:8px;padding:8px;background:var(--at-bg);overflow-wrap:anywhere}
.at-panel .at-inspector-header{display:flex;justify-content:space-between;align-items:center;gap:6px;position:sticky;top:-8px;background:var(--at-bg);padding:2px 0 6px;z-index:1}
.at-panel .at-inspector-header h2{margin:0}
.at-panel .at-inspector section{border-top:1px solid var(--at-border);padding:5px 0}
.at-panel .at-inspector section > h4{font-weight:700;color:var(--at-fg);border-inline-start:3px solid var(--at-primary);padding-inline-start:6px;margin-bottom:4px}
.at-panel .at-inspector section > h5{font-size:12px;font-weight:700;color:var(--at-fg);border-inline-start:2px solid color-mix(in srgb,var(--at-primary) 65%,var(--at-border));padding-inline-start:6px;margin:0 0 4px}
.at-panel .at-code-block{white-space:pre-wrap;overflow-wrap:anywhere;max-height:140px;overflow:auto;background:color-mix(in srgb,var(--at-fg) 6%,var(--at-bg));border:1px solid var(--at-border);border-radius:5px;padding:6px;margin:4px 0;font:12px/1.4 ui-monospace,monospace}
.at-panel .at-check{margin-bottom:6px}
.at-panel .at-code-dialog{width:min(720px,calc(100vw - 32px));max-height:80vh;color:var(--at-fg);background:var(--at-bg);border:1px solid var(--at-border);border-radius:8px;padding:12px}
.at-panel .at-code-dialog::backdrop{background:color-mix(in srgb,var(--at-fg) 30%,transparent)}
.at-panel .at-code-dialog header{display:flex;align-items:center;justify-content:space-between;gap:8px}
.at-panel .at-code-dialog pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:65vh;overflow:auto;font:12px/1.5 ui-monospace,monospace}
.at-panel .at-inspector section > :last-child{margin-bottom:0}
.at-panel .at-safe-text{white-space:pre-wrap;overflow-wrap:anywhere}
.at-panel .at-inspector dl{display:grid;grid-template-columns:minmax(64px,auto) minmax(0,1fr);gap:3px 6px;margin:4px 0}
.at-panel .at-inspector ul,.at-panel .at-inspector ol{margin:4px 0;padding-inline-start:18px}
.at-panel .at-inspector dt{color:var(--at-muted)}
.at-panel .at-inspector dd{margin:0;overflow-wrap:anywhere}
.at-panel .at-inspector a{color:var(--at-primary);overflow-wrap:anywhere}
.at-panel .at-link-button{border:0;padding:2px 4px;min-height:26px;color:var(--at-primary);text-align:start;text-decoration:underline;background:transparent}
.at-panel .at-link-button:hover{background:var(--at-accent)}
.at-panel .at-stale{border-inline-start:4px solid var(--at-danger);padding:6px;background:var(--muted,var(--at-accent))}
.at-panel .at-journal,.at-panel .at-decisions{border:1px solid var(--at-border);border-radius:8px;padding:7px 8px;min-width:0;background:color-mix(in srgb,var(--at-fg) 3%,var(--at-bg))}
.at-panel .at-journal > h2,.at-panel .at-decisions > h2{font-size:13px;font-weight:700;border-inline-start:3px solid var(--at-primary);padding-inline-start:6px;margin-bottom:6px}
.at-panel .at-roster{border:1px solid var(--at-border);border-radius:8px;padding:0;overflow:hidden;background:var(--card,var(--at-bg))}
.at-panel .at-journal li,.at-panel .at-decisions article{padding:5px 2px;border-bottom:1px solid var(--at-border);overflow-wrap:anywhere}
.at-panel .at-journal{font-size:12px;line-height:1.35}
.at-panel .at-journal h2{font-size:13px}
.at-panel .at-journal .at-form-grid{align-items:end;gap:4px}
.at-panel .at-journal label{font-size:12px;gap:2px}
.at-panel .at-journal ol{margin:4px 0}
.at-panel .at-journal li{padding:3px 2px}
.at-panel .at-journal p{margin:2px 0}
.at-panel .at-journal .at-event-meta{color:var(--at-muted);font-size:11px}
.at-panel .at-journal button,.at-panel .at-journal select{min-height:24px;padding:2px 6px;font-size:12px}
.at-panel .at-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,165px),1fr));gap:6px}
.at-panel label{display:grid;min-width:0;gap:3px;font-size:13px;font-weight:600;overflow-wrap:anywhere}
.at-panel input,.at-panel textarea,.at-panel select{width:100%;min-width:0;min-height:28px;border:1px solid var(--at-border);border-radius:5px;padding:3px 6px;background:var(--input,var(--at-bg))}
.at-panel textarea{min-height:64px;resize:vertical}
.at-panel .at-form-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.at-panel .at-error{color:var(--at-danger)}
.at-panel .at-confirmation{border:1px solid var(--at-danger);border-radius:7px;padding:8px;margin:8px 0}
.at-panel .at-confirm-backdrop{position:fixed;inset:0;z-index:1000;background:color-mix(in srgb,var(--at-fg) 30%,transparent);display:grid;place-items:center;padding:16px}
.at-panel .at-confirm{width:min(440px,100%);background:var(--at-bg);border:1px solid var(--at-border);border-radius:10px;padding:12px;box-shadow:0 12px 38px color-mix(in srgb,var(--at-fg) 24%,transparent);overflow-wrap:anywhere}
.at-panel .at-coordination{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:10px}
.at-panel .at-decision{border:1px solid var(--at-border);border-radius:7px;padding:6px;margin:6px 0}
.at-panel .at-choice-list{display:flex;gap:4px;flex-wrap:wrap;margin:6px 0}
.at-panel .at-error pre{white-space:pre-wrap;overflow-wrap:anywhere}
.at-panel .at-task-actions{display:flex;gap:4px;flex-wrap:wrap;margin:6px 0}
.at-panel .at-empty-graph{padding:12px;border:1px dashed var(--at-border);border-radius:8px}
.at-panel .at-mobile-back{display:none}
.at-panel[data-layout=narrow] .at-workspace,.at-panel[data-layout=narrow] .at-workspace[data-inspector=open]{display:block}
.at-panel[data-layout=narrow][data-screen=details] .at-mobile-back{display:inline-flex}
.at-panel[data-layout=narrow] .at-inspector{flex:1 1 auto;min-width:0;max-height:none;min-height:calc(100vh - 56px);border:0;padding:0}
.at-panel[data-layout=narrow] .at-inspector-header{position:sticky;top:0;padding:4px 0;background:var(--at-bg)}
.at-panel[data-layout=narrow] .at-team-heading{display:block}
@media(prefers-reduced-motion:reduce){.at-panel *{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
`;
