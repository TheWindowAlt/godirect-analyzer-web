import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { registerSW } from "virtual:pwa-register";
import Chart from "chart.js/auto";
import zoomPlugin from "chartjs-plugin-zoom";
import godirect from "@vernier/godirect";
import Papa from "papaparse";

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

type IconName =
| "clear"
| "device"
| "start"
| "stop"
| "theme"
| "open"
| "save"
| "reset"
| "more";

function Icon(props: { name: IconName }) {
  return (
    <svg
    class="button-icon"
    viewBox="0 0 24 24"
    width="18"
    height="18"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    >
    {props.name === "clear" && <>
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6M5 7l1 14h12l1-14" />
      <path d="M9 7V4h6v3" />
      </>}

      {props.name === "device" && <>
        <rect x="5" y="3" width="14" height="18" rx="2" />
        <path d="M9 7h6M9 11h6M9 15h3" />
        </>}

        {props.name === "start" && <path d="m8 5 12 7-12 7V5Z" />}
        {props.name === "stop" && <rect x="6" y="6" width="12" height="12" rx="1" />}

        {props.name === "theme" && <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" />
          </>}

          {props.name === "open" && <>
            <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
            <path d="M3 10h18" />
            </>}

            {props.name === "save" && <>
              <path d="M12 3v12m-5-5 5 5 5-5" />
              <path d="M5 17v4h14v-4" />
              </>}

              {props.name === "reset" && <>
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
                </>}

                {props.name === "more" && <>
                  <circle cx="5" cy="12" r="1" />
                  <circle cx="12" cy="12" r="1" />
                  <circle cx="19" cy="12" r="1" />
                  </>}
                  </svg>
  );
}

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
  const [sensors, setSensors] = createSignal<Sensor[]>([]);
  const [selected, setSelected] = createSignal<Sensor[]>([]);
  const [readings, setReadings] = createSignal<Reading[]>([]);
  const [collecting, setCollecting] = createSignal(false);
  const [status, setStatus] = createSignal("Ready to connect");
  const [theme, setTheme] = createSignal<"dark" | "light">(
    localStorage.getItem("analyzer-theme") === "light" ? "light" : "dark"
  );
  const [mobileView, setMobileView] = createSignal<"chart" | "table">("chart");
  const [viewMenuOpen, setViewMenuOpen] = createSignal(false);
  const [menuPosition, setMenuPosition] = createSignal({ x: 0, y: 0 });
  const [viewRange, setViewRange] = createSignal({ ...DEFAULT_VIEW });

  let canvas!: HTMLCanvasElement;
  let fileInput!: HTMLInputElement;
  let chart: Chart | undefined;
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

  function applyTheme(next: "dark" | "light") {
    const colors = {
      dark: { background: "#17191b", theme: "#17191b" },
      light: { background: "#f1f3f4", theme: "#f1f3f4" }
    };

    document.documentElement.dataset.theme = next;
    document.querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", colors[next].theme);

    document.body.style.backgroundColor = colors[next].background;
  }

  onMount(() => {
    document.documentElement.dataset.theme = theme();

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
              drag: {
                enabled: true,
                modifierKey: "shift"
              },
              onZoomComplete: ({ chart }) => snapView(chart)
            },
            pan: {
              enabled: false
            }
          }
        }
      }
    });

    const closeMenuOnOutsideClick = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        !target.closest(".view-menu, .view-controls-button")
      ) {
        setViewMenuOpen(false);
      }
    };

    const closeMenuOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setViewMenuOpen(false);
    };

      document.addEventListener("pointerdown", closeMenuOnOutsideClick);
      document.addEventListener("keydown", closeMenuOnEscape);

      onCleanup(() => {
        document.removeEventListener("pointerdown", closeMenuOnOutsideClick);
        document.removeEventListener("keydown", closeMenuOnEscape);
      });
  });

  onCleanup(() => {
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

    // Use the normal update so new readings animate.
    chart.update();
  }

  function openViewMenu(x: number, y: number) {
    if (chart) {
      setViewRange({
        xMin: chart.scales.x.min,
        xMax: chart.scales.x.max,
        yMin: chart.scales.y.min,
        yMax: chart.scales.y.max
      });
    }

    setMenuPosition({
      x: Math.max(8, Math.min(x, window.innerWidth - 250)),
                    y: Math.max(8, Math.min(y, window.innerHeight - 280))
    });
    setViewMenuOpen(true);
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

  async function connectDevice() {
    try {
      setStatus("Choose a device in the browser prompt…");

      // The device picker must be called from a user action.
      const connectedDevice = await godirect.selectDevice();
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

  function toggleTheme() {
    const next = theme() === "dark" ? "light" : "dark";
    setTheme(next);
    localStorage.setItem("analyzer-theme", next);
    applyTheme(next);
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
    <p>Scroll or pinch to zoom · Shift-drag to zoom an area</p>
    </div>

    <button
    class="icon-button view-controls-button"
    onClick={event =>
      openViewMenu(event.clientX, event.clientY)
    }
    >
    View
    </button>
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
    <div
    class="view-menu"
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
    <Icon name={collecting() ? "stop" : "start"} />
    <span>{collecting() ? "Stop collection" : "Start collection"}</span>
    </button>

    <button class="dock-button" onClick={connectDevice}>
    <Icon name="device" />
    <span>Select device</span>
    </button>
    </div>

    <div class="desktop-tools">
    <button
    class="dock-button"
    onClick={clearReadings}
    disabled={collecting()}
    >
    <Icon name="clear" />
    <span>Clear</span>
    </button>

    <button class="dock-button" onClick={toggleTheme}>
    <Icon name="theme" />
    <span>{theme() === "dark" ? "Light mode" : "Dark mode"}</span>
    </button>

    <button class="dock-button" onClick={() => fileInput.click()}>
    <Icon name="open" />
    <span>Open CSV</span>
    </button>

    <button class="dock-button" onClick={saveCsv}>
    <Icon name="save" />
    <span>Export CSV</span>
    </button>
    </div>

    <details class="mobile-tools">
    <summary aria-label="More options" title="More options">
    <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="5" r="1.5" />
    <circle cx="12" cy="12" r="1.5" />
    <circle cx="12" cy="19" r="1.5" />
    </svg>
    </summary>
    <div class="mobile-tools-menu">
    <button
    class="dock-button"
    onClick={clearReadings}
    disabled={collecting()}
    >
    <Icon name="clear" />
    <span>Clear</span>
    </button>
    <button class="dock-button" onClick={toggleTheme}>
    <Icon name="theme" />
    <span>{theme() === "dark" ? "Light mode" : "Dark mode"}</span>
    </button>
    <button class="dock-button" onClick={() => fileInput.click()}>
    <Icon name="open" />
    <span>Open CSV</span>
    </button>
    <button class="dock-button" onClick={saveCsv}>
    <Icon name="save" />
    <span>Export CSV</span>
    </button>
    </div>
    </details>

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
      </>
  );
}
