"use strict";

// Встраивается в штатную страницу General. Поля статуса не содержат ID
// аккаунтов, названий чатов, путей или содержимого сообщений.
function renderHistorySettings({ React, Section, Stack, Button, Panel }) {
  const h = React.createElement;
  const [status, setStatus] = React.useState(null);
  const [pending, setPending] = React.useState(false);
  const [viewerOpen, setViewerOpen] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [now, setNow] = React.useState(Date.now);
  const bridge = window.communityLocalHistory;
  React.useEffect(() => {
    if (!bridge?.syncStatus) return;
    let mounted = true, inFlight = false;
    async function refresh() {
      if (!mounted || inFlight) return;
      inFlight = true;
      try {
        const result = await bridge.syncStatus();
        if (mounted && result?.ok) {
          setStatus(result.status);
          setNow(Date.now());
        } else if (mounted) {
          setStatus(null);
          setError(result?.code ?? "STATUS_UNAVAILABLE");
        }
      } catch {
        if (mounted) setError("STATUS_UNAVAILABLE");
      } finally { inFlight = false; }
    }
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => { mounted = false; clearInterval(timer); };
  }, [bridge]);
  if (!bridge?.syncStatus) return h(Section, null, h(Section.Header, { title: "Локальная история ChatGPT" }),
    h(Section.Content, null, h("p", null, "Интерфейс локальной истории недоступен. Требуется актуальная сборка клиента.")));
  const labels = {
    idle: "Ожидает запуска", listing: "Перечисление чатов и проектов",
    fetching: "Загрузка истории", committing: "Сохранение на диск", recovering: "Проверка локального архива",
    paused: "Приостановлено", cancelled: "Отменено", failed: "Ошибка", disabled: "Отключено",
  };
  const working = pending || status?.running || status?.starting;
  const paused = status?.state === "paused";
  const canResume = paused && status?.ownsSession && !working;
  const cooldown = status?.retryAt > now;
  const stats = [
    ["Страниц", status?.pages], ["Проектов", status?.projects], ["Найдено чатов", status?.listed],
    ["Обработано", status?.processed], ["Записано", status?.saved],
    ["Уже сохранено (без сверки)", status?.alreadyPresent], ["Совпала ревизия", status?.revisionSkipped], ["Без изменений", status?.unchanged],
    ["Пропущено при записи", status?.skipped], ["Отложено из-за сервера", status?.deferred], ["Исключено в списках", status?.excluded],
    ["Ошибки индекса", status?.derivedErrors], ["Пропуски списков", status?.listGaps],
  ];
  async function command(name) {
    setPending(true);
    setError(null);
    try {
      const result = await bridge[name]();
      if (result?.ok) { if (result.status) setStatus(result.status); }
      else if (result?.code !== "CANCELLED") setError([result?.code ?? "SYNC_ERROR", result?.stage, result?.cause].filter(Boolean).join(" / "));
    } catch { setError("IPC_UNAVAILABLE"); }
    finally { setPending(false); }
  }
  const action = (name, label, disabled) => h(Button, {
    color: "secondary", size: "toolbar", disabled, onClick: () => void command(name),
  }, label);
  const message = status?.anotherWindow ? "Синхронизацией управляет другое окно." :
    status?.starting ? "Ожидается подтверждение" :
    status?.pauseRequested ? "Пауза после текущей операции" :
    cooldown && status?.running ? "Ожидание перед автоматическим повтором" :
    status?.scanFinished ? (status.missingOnly ? "Дозагрузка завершена. Актуальность ранее сохраненных снимков не проверялась." : "Проход завершен. Исчерпывающая полнота не подтверждена.") :
    labels[status?.state] ?? "Проверка состояния";
  return h(Section, null,
    h(Section.Header, { title: "Локальная история ChatGPT" }),
    h(Section.Content, null, h(Stack, null,
      h("div", { style: { padding: "12px 16px", display: "grid", gap: 12 } },
        h("p", { className: "text-sm text-secondary" },
          "Локальные JSON и Markdown. Без шифрования, без изменения облачных данных. Автоматический запуск отключен."),
        h("div", { role: "status", "aria-live": "polite", className: "text-sm" }, message),
        status?.listed > 0 && h("div", null,
          h("progress", { value: Math.min(status.processed ?? 0, status.listed), max: status.listed,
            style: { width: "100%" }, "aria-label": "Проверено бесед" }),
          h("span", { className: "text-xs text-secondary" }, (status.processed ?? 0) + " / " + status.listed)),
        h("dl", { style: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "4px 16px" } },
          stats.filter(([, count]) => Number.isSafeInteger(count)).flatMap(([name, count]) => [
            h("dt", { key: name, className: "text-sm text-secondary" }, name),
            h("dd", { key: name + "-value", className: "text-sm tabular-nums" }, String(count)),
          ])),
        status?.skipReasons && Object.keys(status.skipReasons).length > 0 &&
          h("p", { className: "text-xs text-secondary" },
            Object.entries(status.skipReasons).map(([code, count]) => code + ": " + count).join(", ")),
        status?.lastError && h("p", { role: "status", className: "text-sm" }, "Состояние: " + status.lastError + (status.errorStage ? " (" + status.errorStage + ")" : "") +
            (canResume ? ". Можно продолжить с текущей позиции." : "")),
        error && h("p", { role: "alert", className: "text-sm" }, "Операция: " + error),
        cooldown && h("p", { className: "text-sm text-secondary" },
          "Ограничение сервиса. Продолжение через " + Math.ceil((status.retryAt - now) / 1000) + " сек."),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: 8 } },
          h(Button,{color:"secondary",size:"toolbar",disabled:pending||!bridge.openViewer||!Panel,onClick:()=>setViewerOpen(true)},"Открыть локальную историю"),
          viewerOpen && Panel && h(Panel,{onClose:()=>setViewerOpen(false)}),
          action("syncStart", "Начать синхронизацию", !status || working || paused || cooldown || status.anotherWindow),
          action("syncRestore", "Восстановить очередь", !status || working || paused || status.anotherWindow || !bridge.syncRestore),
          action("syncMissing", "Дозагрузить отсутствующие", !status || working || paused || cooldown || status.anotherWindow || !bridge.syncMissing),
          action("syncPause", "Пауза", !status?.ownsSession || !status?.running || status?.pauseRequested || pending),
          action("syncResume", "Следующая порция", !canResume || cooldown),
          action("syncResumeAll", "Продолжить до конца", !canResume || cooldown),
          action("syncDefer", "Отложить проблемный чат", !canResume || cooldown || !/^HTTP_5\d\d$/.test(status?.lastError ?? "") || !["DETAIL","STREAM_STATUS"].includes(status?.errorStage) || !bridge.syncDefer),
          action("syncCancel", "Отменить", !status?.ownsSession || !(status.running || paused) || pending)),
        h("p", { className: "text-xs text-secondary" },
          "Интервал запросов: " + ((status?.requestIntervalMs ?? 3000)/1000) + " сек. При сбоях интервал увеличивается. В непрерывном режиме до двух автоматических повторов на позиции, не более 12 за запуск продолжения. Отложенные беседы можно дозагрузить позже. После перезапуска используй восстановление очереди. Отмена останавливает проход, сохраняя последний checkpoint. Новый проход заменяет его.")
      )
    ))
  );
}

module.exports = { renderHistorySettings };
