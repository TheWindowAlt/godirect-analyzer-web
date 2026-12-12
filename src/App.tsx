import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import Chart from "chart.js/auto";
import zoomPlugin from "chartjs-plugin-zoom";
import godirect from "@vernier/godirect";
import Papa from "papaparse";

Chart.register(zoomPlugin);

type Sensor = {
  name?: string;
  unit?: string;
  value?: number;
  enabled?: boolean;
  setEnabled: (enabled: boolean) => void;
  on: (event: string, callback: (sensor: Sensor) => void) => void;
};

type Reading = {
  time: number;
  values: number[];
};

const SAMPLE_PERIOD_MS = 250;
const MAX_CHART_POINTS = 2000;

export default function App() {
  const [device, setDevice] = createSignal<any>(null);
  const [sensors, setSensors] = createSignal<Sensor[]>([]);
  const [selected, setSelected] = createSignal<Sensor[]>([]);
  const [readings, setReadings] = createSignal<Reading[]>([]);
  const [collecting, setCollecting] = createSignal(false);
  const [status, setStatus] = createSignal("Ready to connect");
  const [theme, setTheme] = createSignal<"dark" | "light">("dark");
  const [mobileView, setMobileView] = createSignal<"chart" | "table">("chart");

  let canvas!: HTMLCanvasElement;
  let fileInput!: HTMLInputElement;
  let chart: Chart | undefined;
  let startedAt = 0;
  let latestValues = new Map<Sensor, number>();

  const headers = () => [
    "Time (s)",
    ...selected().map(sensor =>
    `${sensor.name || "Sensor"}${sensor.unit ? ` (${sensor.unit})` : ""}`
    )
  ];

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
                      ticks: { stepSize: 5 }
          },
          y: {
            min: -50,
            max: 50,
            title: { display: true, text: "Measurement" },
            ticks: { stepSize: 10 }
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
              enabled: true,
              mode: "xy",
              onPanComplete: ({ chart }) => snapView(chart)
            }
          }
        }
      }
    });
  });

  function snapView(chart: Chart) {
    for (const [axis, step] of [["x", 5], ["y", 10]] as const) {
      const scale = chart.scales[axis];

      const snapIfClose = (value: number) => {
        const nearest = Math.round(value / step) * step;
        return Math.abs(value - nearest) <= 1 ? nearest : value;
      };

      const min = snapIfClose(scale.min);
      const max = snapIfClose(scale.max);

      chart.options.scales![axis]!.min =
      axis === "x" ? Math.max(0, min) : min;
      chart.options.scales![axis]!.max = max;
    }

    chart.update();
  }

  onCleanup(() => {
    chart?.destroy();
  });

  function updateChart() {
    if (!chart) return;

    const currentSensors = selected();
    const currentReadings = readings();

    chart.data.datasets = currentSensors.map((_, index) => ({
      label: headers()[index + 1],
                                                                 pointRadius: 0,
                                                                 data: currentReadings
                                                                 .slice(-MAX_CHART_POINTS)
                                                                 .map(row => ({ x: row.time, y: row.values[index] }))
                                                                 .filter(point => Number.isFinite(point.y))
    }));

    chart.update("none");
  }

  async function connectDevice() {
    try {
      setStatus("Choose a device in the browser prompt…");

      // Must be called directly from a user click.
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
      latestValues.clear();
      updateChart();

      // Subscribe once, then record readings while collection is active.
      availableSensors.forEach(sensor => {
        sensor.on("value-changed", changedSensor => {
          if (!collecting() || !selected().includes(changedSensor)) return;

          latestValues.set(changedSensor, Number(changedSensor.value));

          const values = selected().map(item =>
          latestValues.get(item) ?? NaN
          );

          const time = (performance.now() - startedAt) / 1000;
          setReadings(rows => [...rows, { time, values }]);
          updateChart();
        });
      });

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
    latestValues.clear();
    updateChart();
  }

  function toggleCollection() {
    const currentDevice = device();

    if (!currentDevice) {
      setStatus("Select a sensor first.");
      return;
    }

    if (collecting()) {
      setCollecting(false);
      try {
        currentDevice.stop();
      } catch (error) {
        setStatus(`Stopped. Device reported: ${String(error)}`);
        return;
      }
      setStatus("Collection stopped.");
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

    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = "go-direct-readings.csv";
    link.click();
    URL.revokeObjectURL(link.href);
  }

  async function openCsv(file?: File) {
    if (!file) return;

    const result = Papa.parse<string[]>(await file.text(), {
      skipEmptyLines: true
    });

    if (result.errors.length || result.data.length < 2) {
      setStatus("Could not read that CSV file.");
      return;
    }

    const [csvHeaders, ...rows] = result.data;
    const numericRows = rows.map(row => row.map(Number));

    if (
      numericRows.some(row =>
      row.length !== csvHeaders.length ||
      row.some(value => !Number.isFinite(value))
      )
    ) {
      setStatus("CSV must have a header and numeric data rows.");
      return;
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

    updateChart();
    setStatus(`Loaded ${numericRows.length} rows from ${file.name}`);
  }

  function toggleTheme() {
    const next = theme() === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem("analyzer-theme", next);
  }

  const [viewMenuOpen, setViewMenuOpen] = createSignal(false);
  const [menuPosition, setMenuPosition] = createSignal({ x: 0, y: 0 });
  const defaultView = { xMin: 0, xMax: 60, yMin: -50, yMax: 50 };
  const [viewRange, setViewRange] = createSignal({ ...defaultView });

  function applyViewRange() {
    const range = viewRange();
    if (
      !chart ||
      !Object.values(range).every(Number.isFinite) ||
      range.xMin < 0 ||
      range.xMin >= range.xMax ||
      range.yMin >= range.yMax
    ) {
      setStatus("Enter valid ranges. Time must start at zero or above.");
      return;
    }

    chart.options.scales!.x!.min = range.xMin;
    chart.options.scales!.x!.max = range.xMax;
    chart.options.scales!.y!.min = range.yMin;
    chart.options.scales!.y!.max = range.yMax;
    chart.update("none");
    setViewMenuOpen(false);
  }

  function resetChartView() {
    if (!chart) return;
    chart.resetZoom();
    setViewRange({ ...defaultView });
    chart.options.scales!.x!.min = defaultView.xMin;
    chart.options.scales!.x!.max = defaultView.xMax;
    chart.options.scales!.y!.min = defaultView.yMin;
    chart.options.scales!.y!.max = defaultView.yMax;
    chart.update("none");
    setViewMenuOpen(false);
  }

  return (
    <>
    <header class="topbar">
    <div class="app-name">
    <span class="brand-icon">G</span>
    <strong>Go Direct Analyzer</strong>
    <span class="app-version">v0.1.0</span>
    </div>

    {/* Mobile-only status and tabs */}
    <div class="mobile-status">
    <span class="status-dot" />
    <span>{device()?.name || "No device"}</span>
    <span>{status()}</span>
    </div>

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
    <section class="chart-area" aria-label="Live chart">
    <div class="area-heading">
    <div>
    <h1>Live chart</h1>
    <p>Pinch or scroll to zoom · drag to pan</p>
    </div>
    <button class="icon-button" onClick={resetChartView}>
    Reset view
    </button>
    </div>

    <div
    class="chart-wrap"
    onContextMenu={event => {
      event.preventDefault();
      setMenuPosition({
        x: Math.max(8, Math.min(event.clientX, window.innerWidth - 250)),
                      y: Math.max(8, Math.min(event.clientY, window.innerHeight - 280))
      });
      setViewMenuOpen(true);
    }}
    >
    <canvas ref={canvas} />

    {/* Keep your existing right-click view menu here. */}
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
      setViewRange({
        ...viewRange(),
                   xMin: event.currentTarget.valueAsNumber
      })
    }
    />
    </label>

    <label>
    Time max
    <input
    type="number"
    value={viewRange().xMax}
    onInput={event =>
      setViewRange({
        ...viewRange(),
                   xMax: event.currentTarget.valueAsNumber
      })
    }
    />
    </label>

    <label>
    Y min
    <input
    type="number"
    value={viewRange().yMin}
    onInput={event =>
      setViewRange({
        ...viewRange(),
                   yMin: event.currentTarget.valueAsNumber
      })
    }
    />
    </label>

    <label>
    Y max
    <input
    type="number"
    value={viewRange().yMax}
    onInput={event =>
      setViewRange({
        ...viewRange(),
                   yMax: event.currentTarget.valueAsNumber
      })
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

    <section class="table-area" aria-label="Sensor readings">
    <div class="area-heading">
    <div>
    <h2>Readings</h2>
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
        <td>{Number.isFinite(value) ? value.toFixed(3) : "—"}</td>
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
    <div class="dock-status">
    <span class="status-dot" />
    <span>{device()?.name || "No device"}</span>
    <span class="status-message">{status()}</span>
    </div>

    <div class="dock-main-actions">
    <button
    class="dock-button"
    onClick={clearReadings}
    disabled={collecting()}
    >
    Clear
    </button>
    <button class="dock-button" onClick={connectDevice}>
    Select device
    </button>
    <button
    class="dock-button primary"
    disabled={!device() || selected().length === 0}
    onClick={toggleCollection}
    >
    {collecting() ? "Stop collection" : "Start collection"}
    </button>
    </div>

    <div class="desktop-tools">
    <button class="dock-button" onClick={toggleTheme}>
    {theme() === "dark" ? "Light mode" : "Dark mode"}
    </button>
    <button class="dock-button" onClick={() => fileInput.click()}>
    Open CSV
    </button>
    <button class="dock-button" onClick={saveCsv}>
    Export CSV
    </button>
    </div>

    <details class="mobile-tools">
    <summary>More</summary>
    <div class="mobile-tools-menu">
    <button class="dock-button" onClick={toggleTheme}>
    {theme() === "dark" ? "Light mode" : "Dark mode"}
    </button>
    <button class="dock-button" onClick={() => fileInput.click()}>
    Open CSV
    </button>
    <button class="dock-button" onClick={saveCsv}>
    Export CSV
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
    <span class="dock-label">Channels</span>
    <div class="sensor-list">
    <For each={sensors()}>{sensor =>
      <label class="sensor-chip">
      <input
      type="checkbox"
      checked={selected().includes(sensor)}
      disabled={collecting()}
      onChange={() => toggleSensor(sensor)}
      />
      {sensor.name || "Sensor"}{sensor.unit ? ` (${sensor.unit})` : ""}
      </label>
    }</For>
    {sensors().length === 0 &&
      <span class="empty-note">No device selected</span>}
      </div>
      </div>
      </aside>
      </>
  );
}
