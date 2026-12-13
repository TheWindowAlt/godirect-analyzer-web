import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { registerSW } from "virtual:pwa-register";
import Chart from "chart.js/auto";
import zoomPlugin from "chartjs-plugin-zoom";
import godirect from "@vernier/godirect";
import Papa from "papaparse";
import {
  Bluetooth,
  Usb,
  MoreVertical,
  Play,
  Square,
  Radio,
  Trash2,
  FolderOpen,
  Download
} from "lucide-solid";
import appIcon from "/src/icon.svg";

Chart.register(zoomPlugin);

type Sensor = {
  name?: string;
  unit?: string;
  value?: number;
  setEnabled: (enabled: boolean) => void;
  on: (event: string, callback: (sensor: Sensor) => void) => void;
};

type Reading = {
  time: number;
  values: number[];
};

type ViewRange = {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
};

const SAMPLE_PERIOD_MS = 250;
const MAX_CHART_POINTS = 2000;
const DEFAULT_VIEW: ViewRange = {
  xMin: 0,
  xMax: 60,
  yMin: -50,
  yMax: 50
};

registerSW({
  immediate: true,

  onRegisteredSW(
    _url: string,
    registration: ServiceWorkerRegistration | undefined
  ) {
    if (!registration) return;

    window.setInterval(() => {
      void registration.update();
    }, 60 * 60 * 1000);

    window.addEventListener("focus", () => {
      void registration.update();
    });
  },

  onRegisterError(error: unknown) {
    console.error("Service worker registration failed:", error);
  }
});

export default function App() {
  const [device, setDevice] = createSignal<any>(null);
  const [connectionPickerOpen, setConnectionPickerOpen] = createSignal(false);
  const [sensors, setSensors] = createSignal<Sensor[]>([]);
  const [selected, setSelected] = createSignal<Sensor[]>([]);
  const [readings, setReadings] = createSignal<Reading[]>([]);
  const [collecting, setCollecting] = createSignal(false);
  const [status, setStatus] = createSignal("Ready to connect");
  const [mobileView, setMobileView] = createSignal<"chart" | "table">("chart");
  const [viewMenuOpen, setViewMenuOpen] = createSignal(false);
  const [menuPosition, setMenuPosition] = createSignal({ x: 0, y: 0 });
  const [viewRange, setViewRange] = createSignal({ ...DEFAULT_VIEW });
  const [viewMenuClosing, setViewMenuClosing] = createSignal(false);
  const [moreMenuOpen, setMoreMenuOpen] = createSignal(false);
  const [moreMenuClosing, setMoreMenuClosing] = createSignal(false);
  const [connectionPickerClosing, setConnectionPickerClosing] = createSignal(false);

  let viewMenuTimer: number | undefined;
  let moreMenuTimer: number | undefined;
  let connectionDialogTimer: number | undefined;
  let canvas!: HTMLCanvasElement;
  let fileInput!: HTMLInputElement;
  let chart: Chart | undefined;
  let chartInteracting = false;
  let startedAt = 0;
  let timeOffset = 0;
  const latestValues = new Map<Sensor, number>();
  const sensorsWithListeners = new WeakSet<Sensor>();

  const headers = () => [
    "Time (s)",
    ...selected().map(sensor =>
    `${sensor.name || "Sensor"}${sensor.unit ? ` (${sensor.unit})` : ""}`
    )
  ];

  onMount(() => {

    chart = new Chart(canvas, {
      type: "line",
      data: {
        datasets: []
      },
      options: {
        animation: {
          duration: 100,
          easing: "easeOutQuart"
        },
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: "linear",
            min: 0,
            max: 60,
            title: { display: true, text: "Time (s)" },
                      ticks: { stepSize: 5, color: "#a1a7ac" },
                      grid: { color: "#343a3e" }
          },
          y: {
            min: -50,
            max: 50,
            title: { display: true, text: "Measurement" },
            ticks: { stepSize: 10, color: "#a1a7ac" },
            grid: { color: "#343a3e" }
          }
        },
        plugins: {
          zoom: {
            limits: { x: { min: 0 } },
            zoom: {
              mode: "xy",
              wheel: { enabled: true, speed: 0.05 },
              pinch: { enabled: true },
              drag: { enabled: true, modifierKey: "shift" },

              onZoomStart: () => {
                chartInteracting = true;
              },
              onZoomComplete: ({ chart }) => {
                chartInteracting = false;
                snapView(chart);
              }
            },
            pan: {
              enabled: true,
              mode: "xy",
              onPanStart: () => {
                chartInteracting = true;
              },
              onPanComplete: ({ chart }) => {
                chartInteracting = false;
                snapView(chart);
              }
            }
          }
        }
      }
    });
    const handleOutsidePointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;

      if (!event.target.closest(".view-menu")) closeViewMenu();
      if (!event.target.closest(".mobile-tools")) closeMoreMenu();
    };

      const handleEscape = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;

        closeViewMenu();
        closeMoreMenu();
        closeConnectionPicker();
      };

      document.addEventListener("pointerdown", handleOutsidePointer);
      document.addEventListener("keydown", handleEscape);

      onCleanup(() => {
        document.removeEventListener("pointerdown", handleOutsidePointer);
        document.removeEventListener("keydown", handleEscape);
      });
  });

  onCleanup(() => {
    window.clearTimeout(viewMenuTimer);
    window.clearTimeout(moreMenuTimer);
    window.clearTimeout(connectionDialogTimer);
    chart?.destroy();
  });

  function snapView(activeChart: Chart) {
    for (const [axis, step] of [["x", 5], ["y", 10]] as const) {
      const scale = activeChart.scales[axis];

      const snapIfClose = (value: number) => {
        const nearest = Math.round(value / step) * step;
        return Math.abs(value - nearest) <= 1 ? nearest : value;
      };

      let min = snapIfClose(scale.min);
      const max = snapIfClose(scale.max);

      if (axis === "x") min = Math.max(0, min);

      activeChart.options.scales![axis]!.min = min;
      activeChart.options.scales![axis]!.max =
      max > min ? max : min + step;
    }

    activeChart.update("none");
  }

  function updateChart() {
    if (!chart) return;

    const currentReadings = readings().slice(-MAX_CHART_POINTS);

    chart.data.datasets = selected().map((_, index) => ({
      label: headers()[index + 1],
      pointRadius: 0,
      data: currentReadings
      .map(row => ({
        x: row.time,
        y: row.values[index]
      }))
      .filter(point => Number.isFinite(point.y))
    }));

    if (!chartInteracting) {
      chart.update();
    }
  }

  function openViewMenu(clientX: number, clientY: number) {
    if (chart) {
      setViewRange({
        xMin: chart.scales.x.min,
        xMax: chart.scales.x.max,
        yMin: chart.scales.y.min,
        yMax: chart.scales.y.max
      });
    }

    // Keep these as viewport coordinates; the menu is position: fixed in a Portal.
    setMenuPosition({ x: clientX, y: clientY });
    setViewMenuClosing(false);
    setViewMenuOpen(true);

    requestAnimationFrame(() => {
      const menu = document.querySelector<HTMLElement>(".view-menu");
      const chartWrap = document.querySelector<HTMLElement>(".chart-wrap");
      if (!menu || !chartWrap) return;

      const bounds = chartWrap.getBoundingClientRect();

      menu.style.maxWidth =
      `${Math.max(0, Math.min(bounds.width - 16, innerWidth - 16))}px`;
      menu.style.maxHeight =
      `${Math.max(0, Math.min(bounds.height - 16, innerHeight - 16))}px`;

      // Measure on the next frame after applying the size limits.
      requestAnimationFrame(() => {
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;

        setMenuPosition({
          x: Math.max(bounds.left + 8, Math.min(clientX, bounds.right - width - 8)),
                        y: Math.max(bounds.top + 8, Math.min(clientY, bounds.bottom - height - 8))
        });
      });
    });
  }

  function closeViewMenu() {
    if (!viewMenuOpen() || viewMenuClosing()) return;
    setViewMenuClosing(true);

    viewMenuTimer = window.setTimeout(() => {
      setViewMenuOpen(false);
      setViewMenuClosing(false);
    }, 180);
  }

  function openMoreMenu() {
    window.clearTimeout(moreMenuTimer);
    setMoreMenuClosing(false);
    setMoreMenuOpen(true);
  }

  function closeMoreMenu() {
    if (!moreMenuOpen() || moreMenuClosing()) return;
    setMoreMenuClosing(true);

    moreMenuTimer = window.setTimeout(() => {
      setMoreMenuOpen(false);
      setMoreMenuClosing(false);
    }, 180);
  }

  function openConnectionPicker() {
    window.clearTimeout(connectionDialogTimer);
    setConnectionPickerClosing(false);
    setConnectionPickerOpen(true);
  }

  function closeConnectionPicker() {
    if (!connectionPickerOpen() || connectionPickerClosing()) return;
    setConnectionPickerClosing(true);

    connectionDialogTimer = window.setTimeout(() => {
      setConnectionPickerOpen(false);
      setConnectionPickerClosing(false);
    }, 200);
  }

  function applyViewRange() {
    const range = viewRange();

    if (
      !chart ||
      !Object.values(range).every(Number.isFinite) ||
      range.xMin < 0 ||
      range.xMin >= range.xMax ||
      range.yMin >= range.yMax
    ) {
      setStatus("Enter valid axis ranges. Time must start at zero or above.");
      return;
    }

    chart.options.scales!.x!.min = range.xMin;
    chart.options.scales!.x!.max = range.xMax;
    chart.options.scales!.y!.min = range.yMin;
    chart.options.scales!.y!.max = range.yMax;
    chart.update();
    setViewMenuOpen(false);
  }

  function resetChartView() {
    if (!chart) return;

    chart.resetZoom();
    setViewRange({ ...DEFAULT_VIEW });

    chart.options.scales!.x!.min = DEFAULT_VIEW.xMin;
    chart.options.scales!.x!.max = DEFAULT_VIEW.xMax;
    chart.options.scales!.y!.min = DEFAULT_VIEW.yMin;
    chart.options.scales!.y!.max = DEFAULT_VIEW.yMax;
    chart.update();

    setViewMenuOpen(false);
  }

  async function connectDevice(method: "bluetooth" | "usb" = "bluetooth") {
    try {
      setStatus(
        method === "usb"
        ? "Choose a USB device in the browser prompt…"
        : "Choose a Bluetooth device in the browser prompt…"
      );

      const connectedDevice =
      await godirect.selectDevice(method === "bluetooth");
      const availableSensors = (connectedDevice.sensors || []) as Sensor[];

      if (!availableSensors.length) {
        setStatus("No sensor channels found.");
        return;
      }

      setDevice(connectedDevice);
      setSensors(availableSensors);

      const defaultSensor =
      availableSensors.find(sensor =>
      sensor.name?.toLowerCase().includes("temp")
      ) || availableSensors[0];

      setSelected([defaultSensor]);
      setReadings([]);
      timeOffset = 0;
      latestValues.clear();

      availableSensors.forEach(sensor => {
        if (sensorsWithListeners.has(sensor)) return;

        sensor.on("value-changed", changedSensor => {
          if (!collecting() || !selected().includes(changedSensor)) return;

          latestValues.set(changedSensor, Number(changedSensor.value));

          const values = selected().map(item =>
          latestValues.get(item) ?? NaN
          );

          const time =
          timeOffset + (performance.now() - startedAt) / 1000;

          setReadings(rows => [...rows, { time, values }]);
          updateChart();
        });

        sensorsWithListeners.add(sensor);
      });

      updateChart();
      setStatus(`Connected: ${connectedDevice.name || "Go Direct device"}`);
    } catch (error) {
      setStatus(`Could not connect: ${String(error)}`);
    }
  }

  function toggleSensor(sensor: Sensor) {
    if (collecting()) return;

    const next = selected().includes(sensor)
    ? selected().filter(item => item !== sensor)
    : [...selected(), sensor];

    setSelected(next);
    setReadings([]);
    timeOffset = 0;
    latestValues.clear();
    updateChart();
  }

  function toggleCollection() {
    const currentDevice = device();

    if (!currentDevice) {
      setStatus("Select a device first.");
      return;
    }

    if (collecting()) {
      setCollecting(false);

      try {
        currentDevice.stop();
        setStatus("Collection stopped.");
      } catch (error) {
        setStatus(`Could not stop cleanly: ${String(error)}`);
      }

      return;
    }

    if (!selected().length) {
      setStatus("Choose at least one sensor channel.");
      return;
    }

    try {
      sensors().forEach(sensor => {
        sensor.setEnabled(selected().includes(sensor));
      });

      latestValues.clear();
      timeOffset = readings().length
      ? readings()[readings().length - 1].time
      : 0;
      startedAt = performance.now();

      setCollecting(true);
      currentDevice.start(SAMPLE_PERIOD_MS);
      setStatus("Collecting measurements…");
    } catch (error) {
      setCollecting(false);
      setStatus(`Could not start collection: ${String(error)}`);
    }
  }

  function clearReadings() {
    if (collecting()) return;

    setReadings([]);
    timeOffset = 0;
    latestValues.clear();
    updateChart();
    setStatus("Readings cleared.");
  }

  function saveCsv() {
    if (!readings().length) {
      setStatus("There is no data to export.");
      return;
    }

    const csv = Papa.unparse([
      headers(),
                             ...readings().map(row => [row.time, ...row.values])
    ]);

    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "go-direct-readings.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function openCsv(file?: File) {
    if (!file) return;

    try {
      const result = Papa.parse<string[]>(await file.text(), {
        skipEmptyLines: true
      });

      if (result.errors.length || result.data.length < 2) {
        throw new Error("CSV needs a header and at least one data row.");
      }

      const [csvHeaders, ...rows] = result.data;

      if (csvHeaders.length < 2) {
        throw new Error("CSV needs a time column and at least one data column.");
      }

      const numericRows = rows.map(row => {
        if (row.length !== csvHeaders.length) {
          throw new Error("A CSV row has the wrong number of columns.");
        }

        return row.map(value => {
          if (value.trim() === "") {
            throw new Error("CSV data cells cannot be blank.");
          }

          const number = Number(value);
          if (!Number.isFinite(number)) {
            throw new Error("CSV data must be numeric.");
          }

          return number;
        });
      });

      if (!numericRows.length) {
        throw new Error("No numeric data rows found.");
      }

      setSelected(csvHeaders.slice(1).map(name => ({
        name,
        value: 0,
        setEnabled: () => {},
                                                   on: () => {}
      })));

      setReadings(numericRows.map(row => ({
        time: row[0],
        values: row.slice(1)
      })));

      timeOffset = numericRows[numericRows.length - 1][0];
      updateChart();
      setStatus(`Loaded ${numericRows.length} rows from ${file.name}`);
    } catch (error) {
      setStatus(`Could not open CSV: ${String(error)}`);
    } finally {
      if (fileInput) fileInput.value = "";
    }
  }

  function setRangeValue(key: keyof ViewRange, value: string) {
    setViewRange(range => ({
      ...range,
      [key]: value === "" ? NaN : Number(value)
    }));
  }

  return (
    <>
    <header class="topbar">
    <div class="app-name">
    <img class="app-icon" src={appIcon} alt="" />
    <strong>Go Direct Analyzer</strong>
    <span class="app-version">v0.1.0</span>
    </div>

    <div class="topbar-status">{status()}</div>
    <div class="mobile-status">{status()}</div>

    <nav class="mobile-tabs" aria-label="Choose view">
    <button
    classList={{ active: mobileView() === "chart" }}
    onClick={() => setMobileView("chart")}
    >
    Chart
    </button>
    <button
    classList={{ active: mobileView() === "table" }}
    onClick={() => setMobileView("table")}
    >
    Table
    </button>
    </nav>
    </header>

    <main class="workspace" data-mobile-view={mobileView()}>
    <section class="chart-area" aria-label="Chart">
    <div class="area-heading">
    <div>
    <p id="desktop-cheading" >Right-click for more options</p>
    <p id="mobile-cheading" >Tap and hold for more options</p>
    </div>
    </div>

    <div
    class="chart-wrap"
    onContextMenu={event => {
      event.preventDefault();
      openViewMenu(event.clientX, event.clientY);
    }}
    >
    <canvas ref={canvas} />

    <Show when={viewMenuOpen()}>
    <Portal>
    <div
    class="view-menu"
    classList={{ closing: viewMenuClosing() }}
    style={{
      left: `${menuPosition().x}px`,
          top: `${menuPosition().y}px`
    }}
    onPointerDown={event => event.stopPropagation()}
    >
    <strong>Chart view</strong>

    <label>
    Time min
    <input
    type="number"
    value={viewRange().xMin}
    onInput={event =>
      setRangeValue("xMin", event.currentTarget.value)
    }
    />
    </label>

    <label>
    Time max
    <input
    type="number"
    value={viewRange().xMax}
    onInput={event =>
      setRangeValue("xMax", event.currentTarget.value)
    }
    />
    </label>

    <label>
    Y min
    <input
    type="number"
    value={viewRange().yMin}
    onInput={event =>
      setRangeValue("yMin", event.currentTarget.value)
    }
    />
    </label>

    <label>
    Y max
    <input
    type="number"
    value={viewRange().yMax}
    onInput={event =>
      setRangeValue("yMax", event.currentTarget.value)
    }
    />
    </label>

    <div class="view-menu-actions">
    <button onClick={applyViewRange}>Apply range</button>
    <button onClick={resetChartView}>Reset view</button>
    </div>
    </div>
    </Portal>
    </Show>
    </div>
    </section>

    <section class="table-area" aria-label="Table">
    <div class="area-heading">
    <div>
    <p>{readings().length} samples</p>
    </div>
    </div>

    <div class="table-wrap">
    <table>
    <thead>
    <tr>
    <For each={headers()}>{header => <th>{header}</th>}</For>
    </tr>
    </thead>
    <tbody>
    <For each={readings()}>{row =>
      <tr>
      <td>{row.time.toFixed(3)}</td>
      <For each={row.values}>{value =>
        <td>
        {Number.isFinite(value) ? value.toFixed(3) : "—"}
        </td>
      }</For>
      </tr>
    }</For>
    </tbody>
    </table>
    </div>
    </section>
    </main>

    <aside class="control-dock" aria-label="Controls and sensor channels">
    <div class="dock-row">
    <div class="dock-main-actions">
    <button
    class="dock-button primary"
    disabled={!device() || selected().length === 0}
    onClick={toggleCollection}
    >
    {collecting()
      ? <Square size={18} aria-hidden="true" />
      : <Play size={18} aria-hidden="true" />}
      <span>{collecting() ? "Stop" : "Start"}</span>
      </button>


    <button class="dock-button" onClick={openConnectionPicker}>
    <Radio size={18} aria-hidden="true" />
    <span>Select device</span>
    </button>
    </div>

    <div class="desktop-tools">
    <button
    class="dock-button"
    onClick={clearReadings}
    disabled={collecting()}
    >
    <Trash2 size={18} aria-hidden="true" />
    <span>Clear</span>
    </button>

    <button class="dock-button" onClick={() => fileInput.click()}>
    <FolderOpen size={18} aria-hidden="true" />
    <span>Open CSV</span>
    </button>

    <button class="dock-button" onClick={saveCsv}>
    <Download size={18} aria-hidden="true" />
    <span>Export CSV</span>
    </button>
    </div>

    <div class="mobile-tools">
    <button
    class="more-button"
    aria-label="More options"
    aria-expanded={moreMenuOpen()}
    onClick={() => moreMenuOpen() ? closeMoreMenu() : openMoreMenu()}
    >
    <MoreVertical size={20} aria-hidden="true" />
    </button>

    <Show when={moreMenuOpen()}>
    <div
    class="mobile-tools-menu"
    classList={{ closing: moreMenuClosing() }}
    onPointerDown={event => event.stopPropagation()}
    >
    <button
    class="dock-button"
    onClick={clearReadings}
    disabled={collecting()}
    >
    <Trash2 size={18} aria-hidden="true" />
    <span>Clear</span>
    </button>
    <button class="dock-button" onClick={() => fileInput.click()}>
    <FolderOpen size={18} aria-hidden="true" />
    <span>Open CSV</span>
    </button>
    <button class="dock-button" onClick={saveCsv}>
    <Download size={18} aria-hidden="true" />
    <span>Export CSV</span>
    </button>
    </div>
    </Show>
    </div>

    <input
    ref={fileInput}
    type="file"
    accept=".csv,text/csv"
    hidden
    onChange={event => openCsv(event.currentTarget.files?.[0])}
    />
    </div>

    <div class="dock-channels">
    <div class="sensor-list">
    <For each={sensors()}>{sensor =>
      <label class="sensor-chip">
      <input
      type="checkbox"
      checked={selected().includes(sensor)}
      disabled={collecting()}
      onChange={() => toggleSensor(sensor)}
      />
      {sensor.name || "Sensor"}
      {sensor.unit ? ` (${sensor.unit})` : ""}
      </label>
    }</For>

    {sensors().length === 0 &&
      <span class="empty-note">No device selected</span>}
      </div>

      <div class="device-connection">
      <span class="status-dot" />
      <span>{device()?.name || "No device connected"}</span>
      </div>
      </div>
      </aside>

      <Show when={connectionPickerOpen()}>
      <div
      class="connection-backdrop"
      classList={{ closing: connectionPickerClosing() }}
      onClick={event => {
        if (event.target === event.currentTarget) closeConnectionPicker();
      }}
      >
      <section
      class="connection-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="connection-title"
      >
      <div class="dialog-heading">
      <div>
      <h2 id="connection-title">Connect a sensor</h2>
      <p>How is your Go Direct sensor connected?</p>
      </div>
      <button
      class="dialog-close"
      aria-label="Close"
      onClick={closeConnectionPicker}
      >
      ×
      </button>
      </div>

      <div class="connection-options">
      <button class="connection-option" onClick={() => {
        closeConnectionPicker();
        void connectDevice("bluetooth")}}>
      <span class="connection-option-icon">
      <Bluetooth size={22} strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span>
      <strong>Bluetooth</strong>
      <small>supported on most Chromium-based browsers</small>
      <small>Good mobile support, requires Android 6.0+</small>
      </span>
      </button>
      <button class="connection-option" onClick={() => {
        closeConnectionPicker();
        void connectDevice("usb")}}>
      <span class="connection-option-icon">
      <Usb size={22} strokeWidth={1.8} aria-hidden="true" />
      </span>
      <span>
      <strong>USB</strong>
      <small>supported on less Chromium-based browsers</small>
      <small>Limited mobile support, requires Android 17</small>
      </span>
      </button>
      </div>

      </section>
      </div>
      </Show>
      </>
  );
}
