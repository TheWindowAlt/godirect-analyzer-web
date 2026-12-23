import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { registerSW } from "virtual:pwa-register";
import Chart from "chart.js/auto";
import { LinearScale } from "chart.js";
import { Colors } from "chart.js";
import zoomPlugin from "chartjs-plugin-zoom";
import godirect from "@vernier/godirect";
import Papa from "papaparse";
import {
  Bluetooth,
  Download,
  FolderOpen,
  MoreVertical,
  Play,
  Plus,
  Radio,
  Save,
  Settings,
  Square,
  Trash2,
  Usb,
  X
} from "lucide-solid";

// A linear scale whose ticks always sit on multiples of the step
// (5s on x, 10 on y) regardless of the current min/max, so grid lines
// scroll smoothly when panning instead of shifting their values.
class AlignedLinearScale extends LinearScale {
  static id = "alignedLinear";

  buildTicks() {
    const step = this.axis === "x" ? 5 : 10;
    const min = this.min ?? 0;
    const max = this.max ?? step;

    const ticks: { value: number }[] = [];
    for (
      let value = Math.ceil(min / step) * step;
      value <= max + 1e-9;
      value += step
    ) {
      ticks.push({ value });
    }
    if (!ticks.length) {
      ticks.push({ value: Math.ceil(min / step) * step });
    }
    return ticks as any;
  }
}

Chart.register(zoomPlugin, Colors, AlignedLinearScale);

type Sensor = {
  name?: string;
  unit?: string;
  value?: number;
  setEnabled: (enabled: boolean) => void;
  on: (event: string, callback: (sensor: Sensor) => void) => void;
};

type DeviceLike = {
  name?: string;
  sensors?: Sensor[];
  start: (samplePeriodMs: number) => void;
  stop: () => void;
  close: () => Promise<unknown>;
  on: (event: string, callback: (...args: unknown[]) => void) => unknown;
};

type Channel = {
  id: string;
  deviceId: string;
  label: string;
  dataType: string;
  sensor: Sensor;
};

type DeviceConnection = {
  id: string;
  name: string;
  device: DeviceLike;
  channels: Channel[];
};

type Reading = {
  time: number;
  values: number[];
};

type Recording = {
  id: string;
  name: string;
  channelLabel: string;
  dataType: string;
  sourceChannelId?: string;
  readings: Reading[];
  running: boolean;
  startedAt: number;
  timeOffset: number;
};

type ViewRange = {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
};

function chartAnimation(): any {
  return {
    duration: 250,
    easing: "easeOutQuad",
    // Keep x instant so live scrolling doesn't smear horizontally.
    x: { duration: 0 },
    y: { duration: 250, easing: "easeOutQuad" },
    // Blend line colors when switching active recordings.
    colors: { duration: 250, easing: "easeOutQuad" },
    resize: { duration: 0 }
  };
}

const RECORDINGS_KEY = "gdx-analyzer-recordings";
const SETTINGS_KEY = "gdx-analyzer-settings";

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

    window.setInterval(() => void registration.update(), 60 * 60 * 1000);
    window.addEventListener("focus", () => void registration.update());
  },

  onRegisterError(error: unknown) {
    console.error("Service worker registration failed:", error);
  }
});

export default function App() {
  const [devices, setDevices] = createSignal<DeviceConnection[]>([]);
  const [selectedChannelIds, setSelectedChannelIds] =
  createSignal<string[]>([]);
  const [recordings, setRecordings] = createSignal<Recording[]>(loadRecordings());
  const [activeRecordingId, setActiveRecordingId] = createSignal<string>();
  const [compareRecordingIds, setCompareRecordingIds] =
  createSignal<string[]>([]);
  const [compareMode, setCompareMode] = createSignal(false);
  const [status, setStatus] = createSignal("Ready to connect");
  const [connectionPickerOpen, setConnectionPickerOpen] = createSignal(false);
  const [connectionPickerClosing, setConnectionPickerClosing] =
  createSignal(false);
  const [moreMenuOpen, setMoreMenuOpen] = createSignal(false);
  const [moreMenuClosing, setMoreMenuClosing] = createSignal(false);
  const [mobileView, setMobileView] =
  createSignal<"chart" | "table" | "devices">("chart");
  const [desktopPanel, setDesktopPanel] =
  createSignal<"table" | "devices">("table");
  const [viewMenuOpen, setViewMenuOpen] = createSignal(false);
  const [viewMenuClosing, setViewMenuClosing] = createSignal(false);
  const [menuPosition, setMenuPosition] = createSignal({ x: 0, y: 0 });
  const [viewRange, setViewRange] = createSignal({ ...DEFAULT_VIEW });
  const samplePeriodMs = () =>
  Math.max(10, Math.round(1000 / sampleRateHz()));
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsClosing, setSettingsClosing] = createSignal(false);
  const savedSettings = loadSettings();
  const [sampleRateHz, setSampleRateHz] = createSignal(savedSettings.sampleRateHz);
  const [performanceMode, setPerformanceMode] = createSignal(savedSettings.performanceMode);
  const [theme, setTheme] = createSignal<"light" | "dark">(savedSettings.theme ?? "dark");
  const [autoSave, setAutoSave] = createSignal(savedSettings.autoSave ?? true);
  let canvas!: HTMLCanvasElement;
  let fileInput!: HTMLInputElement;
  let chart: Chart | undefined;
  let chartUpdateTimer: number | undefined;
  let chartInteracting = false;
  let skipAnimationOnce = false;
  let lastPlotIds = "";
  let interpFrame = 0;
  let lastPlottedRecordings: Recording[] = [];
  const liveTargets = new Map<string, { x: number; y: number }>();
  const lastSampleAt = new Map<string, number>();
  let viewMenuTimer: number | undefined;
  let connectionDialogTimer: number | undefined;
  let moreMenuTimer: number | undefined;
  let settingsTimer: number | undefined;
  let pendingSamples: { channelId: string; now: number; value: number }[] = [];
  let sampleFlushTimer: number | undefined;
  const startedDevices = new Set<string>();
  const deviceChannelConfigs = new Map<string, string>();

  const activeRecording = () =>
  recordings().find(recording => recording.id === activeRecordingId());

  const activeReadings = () => activeRecording()?.readings ?? [];

  const activeHeaders = () => [
    "Time (s)",
    activeRecording()?.channelLabel ?? "Measurement"
  ];

  createEffect(() => {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        sampleRateHz: sampleRateHz(),
        performanceMode: performanceMode(),
        theme: theme(),
        autoSave: autoSave()
      })
    );
    document.documentElement.classList.toggle("performance-mode", performanceMode());
    document.documentElement.classList.toggle("theme-light", theme() === "light");

    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute(
        "content",
        theme() === "light" ? "#e8e6e4" : "#17191b"
      );
    }
  });

  // Auto-save recordings to localStorage
  createEffect(() => {
    if (autoSave()) saveRecordings(recordings());
  });

  function dataTypeFor(label: string, unit = ""): string {
    const text = `${label} ${unit}`.toLowerCase();
    const normalizedUnit = unit
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/μ/g, "µ");

    if (/temperature|\btemp\b|°c|°f|kelvin/.test(text)) {
      return "temperature";
    }
    if (/pressure|kpa|mmhg|psi|\bbar\b/.test(text)) {
      return "pressure";
    }
    if (/force|newton/.test(text) || normalizedUnit === "n") {
      return "force";
    }
    if (/acceleration|accelerometer|m\/s²|m\/s\^2/.test(text)) {
      return "acceleration";
    }
    if (/velocity|\bspeed\b/.test(text)) {
      return "velocity";
    }
    if (/position|distance|displacement|length/.test(text)) {
      return "position";
    }
    if (/voltage|potential|\bvolt\b/.test(text) || normalizedUnit === "v") {
      return "voltage";
    }
    if (/current|\bamp\b|ampere/.test(text) || normalizedUnit === "a") {
      return "current";
    }
    if (/resistance|ohm|Ω/.test(text)) {
      return "resistance";
    }
    if (/light|illuminance|lux/.test(text)) {
      return "light";
    }
    if (/\bph\b/.test(text)) {
      return "ph";
    }

    if (normalizedUnit) return `unit:${normalizedUnit}`;

    const normalizedName = label
    .replace(/\([^)]*\)/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

    return `name:${normalizedName}`;
  }

  function csvDataType(label: string): string {
    const unitMatch = label.match(/\(([^)]+)\)\s*$/);
    const unit = unitMatch?.[1] ?? "";
    const name = label.replace(/\([^)]*\)\s*$/, "").trim();

    return dataTypeFor(name || label, unit);
  }

  function findChannel(channelId?: string) {
    if (!channelId) return undefined;

    return devices()
    .flatMap(connection => connection.channels)
    .find(channel => channel.id === channelId);
  }

  function compatibleChannels(recording: Recording) {
    return devices()
    .flatMap(connection => connection.channels)
    .filter(channel => channel.dataType === recording.dataType);
  }

  function canStartRecording(recording: Recording) {
    const channel = findChannel(recording.sourceChannelId);
    if (!channel || channel.dataType !== recording.dataType) return false;

    return !recordings().some(
      other =>
      other.id !== recording.id &&
      other.sourceChannelId === channel.id
    );
  }

  function updateChart() {
    if (!chart) return;

    const plottedRecordings = compareMode()
    ? recordings().filter(recording =>
    compareRecordingIds().includes(recording.id)
    )
    : activeRecording()
    ? [activeRecording()!]
    : [];

    chart.options.plugins!.decimation!.enabled = performanceMode();

    // Only animate when the recording set changes (load/switch/compare).
    // Live capture must stay instant: Chart.js restarts animations on every
    // update, which freezes points mid-ease and corrupts the plotted line.
    const ids = plottedRecordings.map(recording => recording.id).join(",");

    let animation: any = false;
    if (!performanceMode() && !chartInteracting && !skipAnimationOnce) {
      if (ids !== lastPlotIds) animation = chartAnimation();
    }
    skipAnimationOnce = false;
    chart.options.animation = animation;
    lastPlotIds = ids;

    lastPlottedRecordings = plottedRecordings;
    liveTargets.clear();
    for (const recording of plottedRecordings) {
      if (!recording.running) continue;
      const last = recording.readings[recording.readings.length - 1];
      if (last && Number.isFinite(last.values[0])) {
        liveTargets.set(recording.id, { x: last.time, y: last.values[0] });
      }
    }

    chart.data.datasets = plottedRecordings.map(recording => ({
      label: `${recording.name} · ${recording.channelLabel}`,
      pointRadius: 0,
      borderWidth: 2,
      data: recording.readings
      .map(row => ({
        x: row.time,
        y: row.values[0]
      }))
      .filter(point => Number.isFinite(point.y))
    }));

    if (!chartInteracting) chart.update(animation ? undefined : "none");
  }

  function scheduleChartUpdate() {
    if (!performanceMode()) {
      window.clearTimeout(chartUpdateTimer);
      chartUpdateTimer = undefined;
      updateChart();
      return;
    }

    if (chartUpdateTimer !== undefined) return;

    chartUpdateTimer = window.setTimeout(() => {
      chartUpdateTimer = undefined;
      updateChart();
    }, 250);
  }

  function snapView(activeChart: Chart) {
    // Persist the panned/zoomed bounds as-is, with a light magnetic snap
    // to the nearest grid line when within 0.05.
    for (const axis of ["x", "y"] as const) {
      const scale = activeChart.scales[axis];
      const step = axis === "x" ? 5 : 10;
      let min = scale.min;
      const max = scale.max;

      const nearest = Math.round(min / step) * step;
      if (Math.abs(min - nearest) <= 1) min = nearest;

      if (axis === "x") min = Math.max(0, min);

      activeChart.options.scales![axis]!.min = min;
      activeChart.options.scales![axis]!.max =
      max > min ? max : min + 1;
    }

    activeChart.update("none");
  }

  function openViewMenu(clientX: number, clientY: number) {
    window.clearTimeout(viewMenuTimer);

    if (chart) {
      setViewRange({
        xMin: chart.scales.x.min,
        xMax: chart.scales.x.max,
        yMin: chart.scales.y.min,
        yMax: chart.scales.y.max
      });
    }

    setMenuPosition({ x: clientX, y: clientY });
    setViewMenuClosing(false);
    setViewMenuOpen(true);

    requestAnimationFrame(() => {
      const menu = document.querySelector<HTMLElement>(".view-menu");
      const chartArea = document.querySelector<HTMLElement>(".chart-area");
      if (!menu || !chartArea) return;

      const bounds = chartArea.getBoundingClientRect();

      menu.style.maxWidth =
      `${Math.max(120, Math.min(bounds.width - 16, innerWidth - 16))}px`;
      menu.style.maxHeight =
      `${Math.max(100, Math.min(bounds.height - 16, innerHeight - 16))}px`;

      requestAnimationFrame(() => {
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;

        setMenuPosition({
          x: Math.max(
            bounds.left + 8,
            Math.min(clientX, bounds.right - width - 8)
          ),
          y: Math.max(
            bounds.top + 8,
            Math.min(clientY, bounds.bottom - height - 8)
          )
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

  function openSettings() {
    window.clearTimeout(settingsTimer);
    setSettingsClosing(false);
    setSettingsOpen(true);
    closeMoreMenu();
  }

  function closeSettings() {
    if (!settingsOpen() || settingsClosing()) return;

    setSettingsClosing(true);
    settingsTimer = window.setTimeout(() => {
      setSettingsOpen(false);
      setSettingsClosing(false);
    }, 180);
  }

  function loadSettings() {
    const fallback: {
      sampleRateHz: number;
      performanceMode: boolean;
      theme: "light" | "dark";
      autoSave: boolean;
    } = { sampleRateHz: 4, performanceMode: false, theme: "dark", autoSave: true };

    try {
      const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
      const rate = Number(parsed.sampleRateHz);

      return {
        sampleRateHz:
        Number.isFinite(rate) && rate >= 0.1 && rate <= 100
        ? rate
        : fallback.sampleRateHz,
        performanceMode: parsed.performanceMode === true,
        theme: (parsed.theme === "light" ? "light" : "dark") as "light" | "dark",
        autoSave: parsed.autoSave !== false
      };
    } catch {
      return fallback;
    }
  }

  // Recording storage
  function loadRecordings() {
    const fallback: Recording[] = [];

    try {
      const parsed = JSON.parse(localStorage.getItem(RECORDINGS_KEY) ?? "[]");
      
      if (Array.isArray(parsed)) {
        return parsed.map((r: any) => ({
          id: r.id,
          name: r.name || "Recording",
          channelLabel: r.channelLabel,
          dataType: r.dataType,
          readings: Array.isArray(r.readings) ? r.readings : [],
          running: false,
          startedAt: r.startedAt || 0,
          timeOffset: r.timeOffset || 0
        }));
      }
    } catch {
      // Corrupted data, use fallback
    }
    return fallback;
  }

  function saveRecordings(recordings: Recording[]) {
    try {
      localStorage.setItem(RECORDINGS_KEY, JSON.stringify(recordings));
    } catch (error) {
      console.error("Failed to save recordings:", error);
      setStatus(`Storage full or error saving recordings`);
    }
  }

  function deleteRecordingFromStorage(id: string) {
    try {
      const current = loadRecordings();
      const updated = current.filter(r => r.id !== id);
      localStorage.setItem(RECORDINGS_KEY, JSON.stringify(updated));
    } catch (error) {
      console.error("Failed to delete recording from storage:", error);
    }
  }

  function setRangeValue(key: keyof ViewRange, value: string) {
    setViewRange(range => ({
      ...range,
      [key]: value === "" ? NaN : Number(value)
    }));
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
      setStatus("Enter valid chart ranges. Time must be zero or above.");
      return;
    }

    chart.options.scales!.x!.min = range.xMin;
    chart.options.scales!.x!.max = range.xMax;
    chart.options.scales!.y!.min = range.yMin;
    chart.options.scales!.y!.max = range.yMax;
    chart.update("none");
    closeViewMenu();
  }

  function resetChartView() {
    if (!chart) return;

    chart.resetZoom();
    setViewRange({ ...DEFAULT_VIEW });
    chart.options.scales!.x!.min = DEFAULT_VIEW.xMin;
    chart.options.scales!.x!.max = DEFAULT_VIEW.xMax;
    chart.options.scales!.y!.min = DEFAULT_VIEW.yMin;
    chart.options.scales!.y!.max = DEFAULT_VIEW.yMax;
    chart.update("none");
    closeViewMenu();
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
    }, 120);
  }

  async function connectDevice(method: "bluetooth" | "usb") {
    try {
      setStatus(
        method === "usb"
        ? "Choose a USB device in the browser prompt…"
        : "Choose a Bluetooth device in the browser prompt…"
      );

      const device = (await godirect.selectDevice(
        method === "bluetooth"
      )) as unknown as DeviceLike;

      const sensors = device.sensors ?? [];
      if (!sensors.length) {
        setStatus("No sensor channels found on that device.");
        return;
      }

      console.log("debug device", method, device, Object.keys(device));

      const id = crypto.randomUUID();
      const connection: DeviceConnection = {
        id,
        name: device.name || `Go Direct device ${devices().length + 1}`,
        device,
        channels: sensors.map((sensor, index) => {
          const label =
          `${sensor.name || "Sensor"}${sensor.unit ? ` (${sensor.unit})` : ""}`;

          return {
            id: `${id}:${index}`,
            deviceId: id,
            sensor,
            label,
            dataType: dataTypeFor(sensor.name || label, sensor.unit || "")
          };
        })
      };

      const channelIds = new Set(connection.channels.map(channel => channel.id));

      connection.device.on("device-closed", () => {
        startedDevices.delete(connection.id);
        deviceChannelConfigs.delete(connection.id);

        setDevices(previous =>
        previous.filter(item => item.id !== connection.id)
        );

        setSelectedChannelIds(previous =>
        previous.filter(id => !channelIds.has(id))
        );

        setRecordings(previous =>
        previous.map(recording =>
        recording.sourceChannelId &&
        channelIds.has(recording.sourceChannelId)
        ? {
          ...recording,
          sourceChannelId: undefined,
          running: false
        }
        : recording
        )
        );

        setStatus(`Disconnected: ${connection.name}. Recorded data was kept.`);
        scheduleChartUpdate();
      });

      connection.channels.forEach(channel => {
        channel.sensor.on("value-changed", changedSensor => {
          queueSample(channel.id, performance.now(), Number(changedSensor.value));
        });
      });

      setDevices(previous => [...previous, connection]);

      const preferred =
      connection.channels.find(channel =>
      channel.sensor.name?.toLowerCase().includes("temp")
      ) ?? connection.channels[0];

      setSelectedChannelIds([preferred.id]);

      setStatus(
        `Connected to ${connection.name}. Select a channel, then create a recording.`
      );
    } catch (error) {
      setStatus(`Could not connect: ${String(error)}`);
    }
  }

  function createRecording() {
    const selectedChannels = devices()
    .flatMap(connection => connection.channels)
    .filter(channel => selectedChannelIds().includes(channel.id));

    if (!selectedChannels.length) {
      setStatus("Connect a device and select at least one channel.");
      return;
    }

    const created: Recording[] = selectedChannels
    .filter(channel =>
    !recordings().some(
      recording => recording.sourceChannelId === channel.id
    )
    )
    .map(channel => ({
      id: crypto.randomUUID(),
                     name: channel.label,
                     channelLabel: channel.label,
                     dataType: channel.dataType,
                     sourceChannelId: channel.id,
                     readings: [],
                     running: false,
                     startedAt: 0,
                     timeOffset: 0
    }));

    if (!created.length) {
      setStatus("Those sensor channels are already assigned to recordings.");
      return;
    }

    setRecordings(previous => [...previous, ...created]);
    setActiveRecordingId(created[0].id);
    setCompareMode(false);
    setStatus(
      created.length === 1
      ? `Created recording: ${created[0].name}.`
      : `Created ${created.length} recordings.`
    );
    scheduleChartUpdate();
  }

  async function disconnectDevice(connection: DeviceConnection) {
    try {
      await connection.device.close();
    } catch (error) {
      setStatus(`Could not disconnect ${connection.name}: ${String(error)}`);
    }
  }

  function assignRecordingChannel(recordingId: string, channelId: string) {
    const recording = recordings().find(item => item.id === recordingId);
    if (!recording || recording.running) return;

    if (!channelId) {
      setRecordings(previous =>
      previous.map(item =>
      item.id === recordingId
      ? { ...item, sourceChannelId: undefined }
      : item
      )
      );
      setStatus(`Unassigned sensor from ${recording.name}.`);
      return;
    }

    const channel = findChannel(channelId);
    if (!channel) {
      setStatus("That sensor is no longer available in the device list.");
      return;
    }

    if (channel.dataType !== recording.dataType) {
      setStatus("That sensor's data type doesn't match this recording.");
      return;
    }

    const owner = recordings().find(
      item => item.id !== recordingId && item.sourceChannelId === channelId
    );

    if (owner?.running) {
      setStatus("Stop the other recording before assigning this sensor.");
      return;
    }

    setRecordings(previous =>
    previous.map(item => {
      if (item.id === recordingId) {
        return { ...item, sourceChannelId: channelId };
      }

      if (item.sourceChannelId === channelId) {
        return { ...item, sourceChannelId: undefined };
      }

      return item;
    })
    );

    setStatus(`Assigned ${channel.label} to ${recording.name}.`);
  }

  function syncDeviceStreams(nextRecordings: Recording[]) {
    for (const connection of devices()) {
      const enabledChannelIds = [
        ...new Set(
          nextRecordings
          .filter(recording => recording.running && recording.sourceChannelId)
          .map(recording => recording.sourceChannelId!)
          .filter(channelId =>
          connection.channels.some(channel => channel.id === channelId)
          )
        )
      ].sort();

      const config = enabledChannelIds.join("|");

      if (!enabledChannelIds.length) {
        if (startedDevices.has(connection.id)) {
          connection.device.stop();
          startedDevices.delete(connection.id);
          deviceChannelConfigs.delete(connection.id);
        }

        connection.channels.forEach(channel =>
        channel.sensor.setEnabled(false)
        );
        continue;
      }

      const isRunning = startedDevices.has(connection.id);
      if (
        isRunning &&
        deviceChannelConfigs.get(connection.id) === config
      ) {
        continue;
      }

      if (isRunning) {
        connection.device.stop();
        startedDevices.delete(connection.id);
      }

      connection.channels.forEach(channel =>
      channel.sensor.setEnabled(enabledChannelIds.includes(channel.id))
      );

      connection.device.start(samplePeriodMs());
      startedDevices.add(connection.id);
      deviceChannelConfigs.set(connection.id, config);
    }
  }

  function startRecording(recording: Recording) {
    flushSamples();
    const channel = findChannel(recording.sourceChannelId);

    if (!channel || channel.dataType !== recording.dataType) {
      setStatus("Assign a connected, compatible sensor before recording.");
      return;
    }

    const owner = recordings().find(
      item =>
      item.id !== recording.id &&
      item.sourceChannelId === channel.id
    );

    if (owner) {
      setStatus(`This sensor is already assigned to ${owner.name}.`);
      return;
    }

    const previousTime =
    recording.readings[recording.readings.length - 1]?.time ?? 0;

    const nextRecordings = recordings().map(item =>
    item.id === recording.id
    ? {
      ...item,
      running: true,
      startedAt: performance.now(),
                                            timeOffset: previousTime
    }
    : item
    );

    setRecordings(nextRecordings);

    try {
      syncDeviceStreams(nextRecordings);
      setStatus(`Recording ${recording.name}…`);
    } catch (error) {
      const rolledBack = nextRecordings.map(item =>
      item.id === recording.id ? { ...item, running: false } : item
      );

      setRecordings(rolledBack);

      try {
        syncDeviceStreams(rolledBack);
      } catch {
        // Preserve the original start error.
      }

      setStatus(`Could not start recording: ${String(error)}`);
    }

    scheduleChartUpdate();
  }

  function stopRecording(recording: Recording) {
    flushSamples();
    const nextRecordings = recordings().map(item =>
    item.id === recording.id ? { ...item, running: false } : item
    );

    setRecordings(nextRecordings);

    try {
      syncDeviceStreams(nextRecordings);
      setStatus(`Stopped ${recording.name}.`);
    } catch (error) {
      setStatus(`Stopped recording, but device cleanup failed: ${String(error)}`);
    }

    scheduleChartUpdate();
  }

  function changeSampleRate(value: string) {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate < 0.1 || rate > 100) {
      setStatus("Sampling rate must be between 0.1 and 100 Hz.");
      return;
    }

    if (recordings().some(recording => recording.running)) {
      setStatus("Stop all recordings before changing the sampling rate.");
      return;
    }

    setSampleRateHz(rate);
    setStatus(`Sampling rate set to ${rate} Hz.`);
  }

  function queueSample(channelId: string, now: number, value: number) {
    pendingSamples.push({ channelId, now, value });

    if (!performanceMode()) {
      flushSamples();
      return;
    }

    if (sampleFlushTimer === undefined) {
      sampleFlushTimer = window.setTimeout(flushSamples, 250);
    }
  }

  function flushSamples() {
    window.clearTimeout(sampleFlushTimer);
    sampleFlushTimer = undefined;

    if (!pendingSamples.length) return;

    const batch = pendingSamples;
    pendingSamples = [];

    setRecordings(previous =>
    previous.map(recording => {
      if (!recording.running || !recording.sourceChannelId) return recording;

      const mine = batch.filter(
        sample => sample.channelId === recording.sourceChannelId
      );
      if (!mine.length) return recording;

      recording.readings.push(
        ...mine.map(sample => ({
          time: recording.timeOffset + (sample.now - recording.startedAt) / 1000,
                               values: [sample.value]
        }))
      );

      return { ...recording };
    })
    );

    for (const recording of recordings()) {
      if (
        recording.running &&
        recording.sourceChannelId &&
        batch.some(sample => sample.channelId === recording.sourceChannelId)
      ) {
        lastSampleAt.set(recording.id, performance.now());
      }
    }

    scheduleChartUpdate();
    startInterpolation();
  }

  // Smooth streaming: between real samples, ease the newest plotted point
  // from the previous sample to its final value at 60fps.
  function startInterpolation() {
    if (interpFrame || performanceMode() || !chart) return;

    const tick = () => {
      if (
        performanceMode() ||
        chartInteracting ||
        !recordings().some(recording => recording.running)
      ) {
        interpFrame = 0;
        scheduleChartUpdate();
        return;
      }

      const period = 1000 / sampleRateHz();
      const now = performance.now();

      chart!.data.datasets.forEach((dataset, index) => {
        const recording = lastPlottedRecordings[index];
        const target = recording && liveTargets.get(recording.id);
        const points = dataset.data as { x: number; y: number }[];
        if (!target || !recording?.running || points.length < 2) return;

        const prev = points[points.length - 2];
        if (!prev || typeof prev !== "object") return;

        const elapsed = now - (lastSampleAt.get(recording.id) ?? now);
        const t = Math.min(1, elapsed / period);
        points[points.length - 1] = {
          x: prev.x + (target.x - prev.x) * t,
          y: prev.y + (target.y - prev.y) * t
        };
      });

      chart!.update("none");
      interpFrame = window.requestAnimationFrame(tick);
    };

    interpFrame = window.requestAnimationFrame(tick);
  }

  // Mobile bottom sheet: one full-height sheet moved only with
  // translateY between docked / pinned / closed positions.
  const isMobileLayout = () =>
  window.matchMedia("(max-width: 800px)").matches;

  const activeDrawers = new Set<HTMLElement>();

  function applyDrawerLayout(dialog: HTMLElement, animate: boolean) {
    if (!isMobileLayout()) return;
    const offset = dockedOffset(dialog);

    dialog.style.transition = animate ? "transform 200ms ease" : "none";
    dialog.style.setProperty("--drawer-rest", `${offset}px`);
    dialog.style.transform = `translateY(${
      dialog.dataset.pinned === "1" ? 0 : offset
    }px)`;
  }

  // Keep a drawer's position in sync with the current layout.
  function syncDrawerLayout(dialog: HTMLElement) {
    if (!dialog.isConnected) return;

    if (isMobileLayout()) {
      applyDrawerLayout(dialog, false);
    } else {
      // Desktop layout: drop all sheet positioning styles so the
      // dialog centers normally.
      dialog.style.transform = "";
      dialog.style.transition = "";
      dialog.style.removeProperty("--drawer-rest");
    }
  }

  function handleDrawerResize() {
    for (const dialog of activeDrawers) {
      if (!dialog.isConnected) {
        activeDrawers.delete(dialog);
        continue;
      }
      syncDrawerLayout(dialog);
    }
  }

  function dockedOffset(dialog?: HTMLElement) {
    // Measure against the sheet's own height (100dvh) rather than
    // window.innerHeight, which includes browser UI on some mobile
    // browsers and would leave the docked content clipped.
    const viewport = dialog?.offsetHeight || window.innerHeight;
    const maxDocked = Math.min(viewport * 0.85, 640);
    const content = dialog?.querySelector<HTMLElement>(".drawer-content");
    const contentHeight = content ? content.scrollHeight : maxDocked;

    return Math.max(viewport - Math.min(contentHeight, maxDocked), 0);
  }

  function drawerOffset(dialog: HTMLElement) {
    return dialog.dataset.pinned === "1" ? 0 : dockedOffset(dialog);
  }

  function initDrawer(dialog: HTMLElement) {
    // Drop the opening animation once it finishes. Otherwise toggling
    // performance mode off (removing the global animation:none override)
    // re-triggers it. The backdrop fades itself in, so it has to settle
    // too, not just the dialog.
    const backdrop = dialog.closest<HTMLElement>(".connection-backdrop");
    window.setTimeout(() => {
      backdrop?.classList.add("settled");
    }, 220);

    if (!isMobileLayout()) return;
    dialog.dataset.pinned = "0";
    activeDrawers.add(dialog);

    const applyDock = () => syncDrawerLayout(dialog);

    // Solid refs fire before children are attached, so measure after
    // layout; keep re-measuring while the content resizes (fonts, wrap).
    window.requestAnimationFrame(applyDock);

    const content = dialog.querySelector(".drawer-content");
    if (content) {
      const observer = new ResizeObserver(applyDock);
      observer.observe(content);
    }
  }

  function startDrawerDrag(event: PointerEvent, close: () => void) {
    if (!isMobileLayout()) return;

    const target = event.target as HTMLElement;
    if (
      !target.closest(".drawer-handle") &&
      !target.closest(".dialog-heading")
    ) {
      return;
    }
    if (target.closest(".dialog-close")) return;

    const dialog = event.currentTarget as HTMLElement;
    const startOffset = drawerOffset(dialog);
    const docked = dockedOffset(dialog);
    const startY = event.clientY;
    let dy = 0;
    let dragging = false;
    let velocity = 0; // px per ms, from the latest pointer samples
    let lastY = startY;
    let lastTime = 0;

    const move = (moveEvent: PointerEvent) => {
      dy = moveEvent.clientY - startY;

      const now = performance.now();
      if (lastTime) {
        velocity = (moveEvent.clientY - lastY) / Math.max(1, now - lastTime);
      }
      lastTime = now;
      lastY = moveEvent.clientY;

      if (!dragging && Math.abs(dy) > 6) dragging = true;
      if (!dragging) return;

      const offset = Math.min(
        Math.max(startOffset + dy, 0),
        window.innerHeight
      );
      dialog.style.transition = "none";
      dialog.style.transform = `translateY(${offset}px)`;
    };

    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (!dragging) return;

      const viewport = dialog.offsetHeight || window.innerHeight;
      const offset = Math.min(Math.max(startOffset + dy, 0), viewport);
      const wasPinned = startOffset < docked / 2;

      let target: number;
      if (dy < -100) {
        target = 0; // pin
      } else if (wasPinned && dy > 80) {
        // From pinned, the whole span down to the docked position
        // re-docks; only pushing ~80px past docked dismisses.
        target =
        offset > docked + 80 ? dialog.offsetHeight + 40 : docked;
      } else if (dy > 80) {
        target = dialog.offsetHeight + 40; // dismiss
      } else {
        target = offset < docked / 2 ? 0 : docked;
      }

      // Faster drags settle faster: 250ms for a slow release down to
      // 25ms for a quick flick.
      const duration = Math.round(
        Math.min(250, Math.max(25, 250 - Math.abs(velocity) * 70))
      );

      dialog.dataset.pinned = target === 0 ? "1" : "0";
      dialog.style.transition = `transform ${duration}ms ease`;
      dialog.style.transform = `translateY(${target}px)`;

      if (target > dialog.offsetHeight) {
        dialog.style.animation = "none";
        window.setTimeout(close, duration + 10);
      }
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  // Close from any drawer position by sliding out, then unmounting.
  function dismissDrawer(event: MouseEvent, close: () => void) {
    const activator = event.currentTarget as HTMLElement;
    const dialog =
    activator.closest<HTMLElement>(".connection-dialog") ??
    activator.querySelector<HTMLElement>(".connection-dialog");

    if (!isMobileLayout() || !dialog) {
      close();
      return;
    }

    dialog.style.animation = "none";
    dialog.style.transition = "transform 200ms ease-in";
    dialog.style.transform = `translateY(${dialog.offsetHeight + 40}px)`;
    window.setTimeout(close, 210);
  }

  function toggleRecording(recording: Recording) {
    if (recording.running) stopRecording(recording);
    else startRecording(recording);
  }

  function renameRecording(id: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;

    setRecordings(previous =>
    previous.map(recording =>
    recording.id === id ? { ...recording, name: trimmed } : recording
    )
    );

    scheduleChartUpdate();
  }

  function clearRecording(recording: Recording) {
    if (recording.running) return;

    setRecordings(previous =>
    previous.map(item =>
    item.id === recording.id ? { ...item, readings: [] } : item
    )
    );

    setStatus(`Cleared readings from ${recording.name}.`);
    scheduleChartUpdate();
  }

  function removeRecording(recording: Recording) {
    if (recording.running) stopRecording(recording);

    const nextRecordings = recordings().filter(
      item => item.id !== recording.id
    );

    setRecordings(nextRecordings);
    setCompareRecordingIds(previous =>
    previous.filter(id => id !== recording.id)
    );

    deleteRecordingFromStorage(recording.id);

    if (activeRecordingId() === recording.id) {
      setActiveRecordingId(nextRecordings[0]?.id);
      setCompareMode(false);
    }

    scheduleChartUpdate();
  }

  function toggleCompareSelection(id: string) {
    setCompareRecordingIds(previous =>
    previous.includes(id)
    ? previous.filter(item => item !== id)
    : [...previous, id]
    );
  }

  function toggleCompareMode() {
    if (compareMode()) {
      setCompareMode(false);
      scheduleChartUpdate();
      return;
    }

    const chosen = recordings().filter(recording =>
    compareRecordingIds().includes(recording.id)
    );

    if (chosen.length < 2) {
      setStatus("Select at least two recordings to compare.");
      return;
    }

    setCompareMode(true);
    setStatus(`Comparing ${chosen.length} recordings.`);
    scheduleChartUpdate();
  }

  function saveCsv() {
    const recording = activeRecording();

    if (!recording?.readings.length) {
      setStatus("The selected recording has no data to export.");
      return;
    }

    const csv = Papa.unparse([
      ["Time (s)", recording.channelLabel],
                             ...recording.readings.map(row => [row.time, row.values[0]])
    ]);

    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download =
    `${recording.name.toLowerCase().replaceAll(" ", "-")}.csv`;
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

      const fileBaseName = file.name.replace(/\.csv$/i, "");

      const imported: Recording[] = csvHeaders.slice(1).map((header, index) => {
        const channelLabel = header.trim() || `Column ${index + 1}`;

        return {
          id: crypto.randomUUID(),
                                                            name: `${fileBaseName}`,
                                                            channelLabel,
                                                            dataType: csvDataType(channelLabel),
                                                            readings: numericRows.map(row => ({
                                                              time: row[0],
                                                              values: [row[index + 1]]
                                                            })),
                                                            running: false,
                                                            startedAt: 0,
                                                            timeOffset: 0
        };
      });

      setRecordings(previous => [...previous, ...imported]);
      setActiveRecordingId(imported[0]?.id);
      setCompareMode(false);
      setStatus(`Imported ${imported.length} recordings from ${file.name}.`);
      scheduleChartUpdate();
    } catch (error) {
      setStatus(`Could not open CSV: ${String(error)}`);
    } finally {
      if (fileInput) fileInput.value = "";
    }
  }

  onMount(() => {
    window.addEventListener("resize", handleDrawerResize);
    window.addEventListener("orientationchange", handleDrawerResize);

    chart = new Chart(canvas, {
      type: "line",
      data: { datasets: [] },
      options: {
        animation: performanceMode() ? false : chartAnimation(),
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: "alignedLinear" as any,
            min: DEFAULT_VIEW.xMin,
            max: DEFAULT_VIEW.xMax,
            title: { display: true, text: "Time (s)" },
                      ticks: { stepSize: 5, color: "#a1a7ac" },
                      grid: { color: "#343a3e" }
          },
          y: {
            type: "alignedLinear" as any,
            min: DEFAULT_VIEW.yMin,
            max: DEFAULT_VIEW.yMax,
            title: { display: true, text: "Measurement" },
            ticks: { stepSize: 10, color: "#a1a7ac" },
            grid: { color: "#343a3e" }
          }
        },
        plugins: {
          colors: { forceOverride: true },
          zoom: {
            limits: { x: { min: 0 } },
            zoom: {
              mode: "xy",
              wheel: { enabled: true, speed: 0.05 },
              pinch: { enabled: true },
              drag: { enabled: true, modifierKey: "shift" },
              onZoomStart: () => {
                chartInteracting = true;
                if (chart) chart.options.animation = false;
              },
              onZoomComplete: ({ chart: activeChart }) => {
                chartInteracting = false;
                skipAnimationOnce = true;
                snapView(activeChart);
                scheduleChartUpdate();
              }
            },
            pan: {
              enabled: true,
              mode: "xy",
              onPanStart: () => {
                chartInteracting = true;
                if (chart) chart.options.animation = false;
              },
              onPanComplete: ({ chart: activeChart }) => {
                chartInteracting = false;
                skipAnimationOnce = true;
                snapView(activeChart);
                scheduleChartUpdate();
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
        closeConnectionPicker();
        closeMoreMenu();
      };

      document.addEventListener("pointerdown", handleOutsidePointer);
      document.addEventListener("keydown", handleEscape);

      const handleRejection = (event: PromiseRejectionEvent) => {
        setStatus(
          `Device error: ${String(event.reason)}. Try disconnecting and reconnecting.`
        );
      };

      window.addEventListener("unhandledrejection", handleRejection);

      onCleanup(() => {
        document.removeEventListener("pointerdown", handleOutsidePointer);
        document.removeEventListener("keydown", handleEscape);
        window.removeEventListener("unhandledrejection", handleRejection);
      });
  });

  onCleanup(() => {
    window.clearTimeout(viewMenuTimer);
    window.clearTimeout(connectionDialogTimer);
    window.clearTimeout(moreMenuTimer);
    window.clearTimeout(settingsTimer);

    devices().forEach(connection => {
      if (startedDevices.has(connection.id)) {
        try {
          connection.device.stop();
        } catch {
          // Ignore device cleanup errors while leaving the page.
        }
      }
    });

    window.removeEventListener("resize", handleDrawerResize);
    window.removeEventListener("orientationchange", handleDrawerResize);

    chart?.destroy();
  });

  return (
    <>
    <header class="topbar">
    <div class="app-name">
    <img class="app-icon" src="/icon.svg" alt="" />
    <strong>Go Direct Analyzer</strong>
    <span class="app-version">v0.6.0</span>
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
    <button
    classList={{ active: mobileView() === "devices" }}
    onClick={() => setMobileView("devices")}
    >
    Devices
    </button>
    </nav>
    </header>

    <main
    class="workspace"
    data-mobile-view={mobileView()}
    data-desktop-panel={desktopPanel()}
    >
    <section class="chart-area" aria-label="Chart">
    <div class="area-heading">
    <p>
    {compareMode()
      ? `Comparing ${compareRecordingIds().length} recordings`
      : activeRecording()
      ? `${activeRecording()!.name} · ${activeReadings().length} samples`
      : "Select a recording to view its chart"}
      </p>
      <span class="gesture-hint">
      Right-click or tap and hold for chart options
      </span>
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

      <section class="side-panel" aria-label="Data and devices">
      <nav class="panel-tabs" aria-label="Choose panel">
      <button
      classList={{ active: desktopPanel() === "table" }}
      onClick={() => setDesktopPanel("table")}
      >
      Table
      </button>
      <button
      classList={{ active: desktopPanel() === "devices" }}
      onClick={() => setDesktopPanel("devices")}
      >
      Devices
      </button>
      </nav>

      <div class="panel-table">
      <div class="panel-heading">
      <strong>
      {activeRecording()?.name ?? "No recording selected"}
      </strong>
      <span>{activeReadings().length} samples</span>
      </div>

      <div class="table-wrap">
      <table>
      <thead>
      <tr>
      <For each={activeHeaders()}>
      {header => <th>{header}</th>}
      </For>
      </tr>
      </thead>
      <tbody>
      <For each={activeReadings()}>
      {row => (
        <tr>
        <td>{row.time.toFixed(3)}</td>
        <td>
        {Number.isFinite(row.values[0])
          ? row.values[0].toFixed(3)
          : "—"}
          </td>
          </tr>
      )}
      </For>
      </tbody>
      </table>
      </div>
      </div>

      <div class="panel-devices">
      <section class="management-section" aria-label="Connected devices">
      <div class="section-heading">
      <div>
      <strong>Connected devices</strong>
      <span>{devices().length}</span>
      </div>
      </div>

      <Show
      when={devices().length > 0}
      fallback={<p class="empty-note">No devices connected yet.</p>}
      >
      <div class="device-list">
      <For each={devices()}>
      {connection => (
        <article class="device-card">
        <div class="device-card-heading">
        <strong>{connection.name}</strong>
        <span>{connection.channels.length} channels</span>
        <button
        class="small-action"
        onClick={() => void disconnectDevice(connection)}
        >
        Disconnect
        </button>
        </div>

        <div class="channel-list">
        <For each={connection.channels}>
        {channel => (
          <label class="channel-option">
          <input
          type="radio"
          name="selected-channel"
          checked={selectedChannelIds().includes(channel.id)}
          onChange={() => setSelectedChannelIds([channel.id])}
          />
          <span>{channel.label}</span>
          </label>
        )}
        </For>
        </div>
        </article>
      )}
      </For>
      </div>
      </Show>

      <button
      class="dock-button new-recording-button"
      disabled={
        !selectedChannelIds().some(
          id =>
          !recordings().some(
            recording => recording.sourceChannelId === id
          )
        )
      }
      onClick={createRecording}
      >
      <Plus size={17} aria-hidden="true" />
      <span>New recording from selected channels</span>
      </button>
      </section>

      <section class="management-section" aria-label="Recordings">
      <div class="section-heading">
      <div>
      <strong>Recordings</strong>
      <span>{recordings().length}</span>
      </div>
      </div>

      <p class="empty-note">
      Select recordings to compare, then use Compare.
      </p>

      <Show
      when={recordings().length > 0}
      fallback={<p class="empty-note">No recordings yet.</p>}
      >
      <div class="recording-list">
      <For each={recordings()}>
      {recording => (
        <article
        class="recording-card"
        classList={{
          selected: activeRecordingId() === recording.id,
                     recording: recording.running
        }}
        >
        <div class="recording-main">
        <label
        class="compare-check"
        title="Select for comparison"
        >
        <input
        type="checkbox"
        checked={compareRecordingIds().includes(recording.id)}
        onChange={() =>
          toggleCompareSelection(recording.id)
        }
        />
        <span class="sr-only">
        Compare {recording.name}
        </span>
        </label>

        <button
        class="recording-select"
        onClick={() => {
          setActiveRecordingId(recording.id);
          setCompareMode(false);
          scheduleChartUpdate();
        }}
        >
        <span class="recording-name">{recording.name}</span>
        <span class="recording-meta">
        {recording.dataType} · {recording.readings.length} samples
        </span>
        </button>

        <span class="recording-indicator" />
        </div>

        <div class="recording-controls">
        <select
        class="recording-channel-select"
        aria-label={`Assign sensor to ${recording.name}`}
        value={recording.sourceChannelId ?? ""}
        disabled={recording.running}
        onChange={event =>
          assignRecordingChannel(
            recording.id,
            event.currentTarget.value
          )
        }
        >
        <option value="">Unassigned</option>
        <For each={compatibleChannels(recording)}>
        {channel => {
          const owner = recordings().find(
            item =>
            item.id !== recording.id &&
            item.sourceChannelId === channel.id
          );

          return (
            <option
            value={channel.id}
            disabled={!!owner?.running}
            >
            {channel.label}
            {owner
              ? ` · assigned to ${owner.name}`
              : ""}
              </option>
          );
        }}
        </For>
        </select>

        <input
        class="rename-input"
        aria-label={`Rename ${recording.name}`}
        value={recording.name}
        onChange={event =>
          renameRecording(
            recording.id,
            event.currentTarget.value
          )
        }
        />

        <button
        class="recording-icon-button"
        aria-label={
          recording.running
          ? "Stop recording"
          : "Start recording"
        }
        disabled={
          !recording.running &&
          !canStartRecording(recording)
        }
        onClick={() => toggleRecording(recording)}
        >
        {recording.running
          ? <Square size={16} aria-hidden="true" />
          : <Play size={16} aria-hidden="true" />}
          </button>

          <button
          class="recording-icon-button"
          aria-label="Clear recording readings"
          disabled={recording.running}
          onClick={() => clearRecording(recording)}
          >
          <Trash2 size={16} aria-hidden="true" />
          </button>

          <button
          class="recording-icon-button danger"
          aria-label={`Delete ${recording.name}`}
          onClick={() => removeRecording(recording)}
          >
          <X size={16} aria-hidden="true" />
          </button>
          </div>
          </article>
      )}
      </For>
      </div>
      </Show>

      <button
      class="dock-button compare-button"
      classList={{ active: compareMode() }}
      disabled={
        compareRecordingIds().length < 2 && !compareMode()
      }
      onClick={toggleCompareMode}
      >
      {compareMode()
        ? "Exit comparison"
        : "Compare selected recordings"}
        </button>
        </section>
        </div>
        </section>
        </main>

        <aside class="control-dock" aria-label="Recording controls">
        <div class="dock-row">
        <div class="dock-main-actions">
        <button
        class="dock-button primary"
        disabled={
          !activeRecording() ||
          (!activeRecording()!.running &&
          !canStartRecording(activeRecording()!))
        }
        onClick={() => {
          const recording = activeRecording();
          if (recording) toggleRecording(recording);
        }}
        >
        {activeRecording()?.running
          ? <Square size={18} aria-hidden="true" />
          : <Play size={18} aria-hidden="true" />}
          <span>
          {activeRecording()?.running ? "Stop" : "Start"}
          </span>
          </button>

          <button
          class="dock-button"
          onClick={openConnectionPicker}
          >
          <Radio size={18} aria-hidden="true" />
          <span>Connect device</span>
          </button>
          </div>

          <div class="desktop-tools">
          <button
          class="dock-button"
          onClick={() => fileInput.click()}
          >
          <FolderOpen size={18} aria-hidden="true" />
          <span>Open CSV</span>
          </button>

          <button class="dock-button" onClick={saveCsv}>
          <Download size={18} aria-hidden="true" />
          <span>Export active</span>
          </button>

          <button class="dock-button" onClick={() => saveRecordings(recordings())}>
          <Save size={18} aria-hidden="true" />
          <span>Save now</span>
          </button>

          <button
          class="dock-button"
          disabled={!activeRecording() || activeRecording()!.running}
          onClick={() => {
            const recording = activeRecording();
            if (recording) clearRecording(recording);
          }}
          >
          <Trash2 size={18} aria-hidden="true" />
          <span>Clear active</span>
          </button>

          <button class="dock-button" onClick={openSettings}>
          <Settings size={18} aria-hidden="true" />
          <span>Settings</span>
          </button>
          </div>

          <div class="mobile-tools">
          <button
          class="more-button"
          aria-label="More options"
          aria-expanded={moreMenuOpen()}
          onClick={() =>
            moreMenuOpen() ? closeMoreMenu() : openMoreMenu()
          }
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
          onClick={() => {
            closeMoreMenu();
            fileInput.click();
          }}
          >
          <FolderOpen size={17} aria-hidden="true" />
          <span>Open CSV</span>
          </button>

          <button
          class="dock-button"
          onClick={() => {
            closeMoreMenu();
            saveCsv();
          }}
          >
          <Download size={17} aria-hidden="true" />
          <span>Export active</span>
          </button>

          <button
          class="dock-button"
          disabled={!activeRecording() || activeRecording()!.running}
          onClick={() => {
            closeMoreMenu();
            const recording = activeRecording();
            if (recording) clearRecording(recording);
          }}
          >
          <Trash2 size={17} aria-hidden="true" />
          <span>Clear active</span>
          </button>

          <button
          class="dock-button"
          onClick={() => {
            closeMoreMenu();
            saveRecordings(recordings());
            setStatus("Recordings saved.");
          }}
          >
          <Save size={17} aria-hidden="true" />
          <span>Save now</span>
          </button>

          <button
          class="dock-button"
          onClick={() => {
            closeMoreMenu();
            openSettings();
          }}
          >
          <Settings size={17} aria-hidden="true" />
          <span>Settings</span>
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

          <Show when={connectionPickerOpen()}>
          <div
          class="connection-backdrop"
          classList={{ closing: connectionPickerClosing() }}
          onClick={event => {
            if (event.target === event.currentTarget) {
              dismissDrawer(event, closeConnectionPicker);
            }
          }}
          >
          <section
          class="connection-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connection-title"
          ref={initDrawer}
          onPointerDown={event => startDrawerDrag(event, closeConnectionPicker)}
          >
          <div class="drawer-handle" />
          <div class="drawer-content">
          <div class="dialog-heading">
          <div>
          <h2 id="connection-title">Connect a sensor</h2>
          <p>Choose how this Go Direct device is connected.</p>
          </div>

          <button
          class="dialog-close"
          aria-label="Close"
          onClick={event => dismissDrawer(event, closeConnectionPicker)}
          >
          ×
          </button>
          </div>

          <div class="connection-options">
          <button
          class="connection-option"
          onClick={() => {
            closeConnectionPicker();
            void connectDevice("bluetooth");
          }}
          >
          <span class="connection-option-icon">
          <Bluetooth size={22} aria-hidden="true" />
          </span>
          <span>
          <strong>Bluetooth</strong>
          <small>
          Choose a Bluetooth sensor in the browser prompt.
          </small>
          </span>
          </button>

          <button
          class="connection-option"
          onClick={() => {
            closeConnectionPicker();
            void connectDevice("usb");
          }}
          >
          <span class="connection-option-icon">
          <Usb size={22} aria-hidden="true" />
          </span>
          <span>
          <strong>USB</strong>
          <small>
          Choose a USB sensor in the browser prompt.
          </small>
          </span>
          </button>
          </div>
          </div>
          </section>
          </div>
          </Show>

          <Show when={settingsOpen()}>
          <div
          class="connection-backdrop"
          classList={{ closing: settingsClosing() }}
          onClick={event => {
            if (event.target === event.currentTarget) {
              dismissDrawer(event, closeSettings);
            }
          }}
          >
          <section
          class="connection-dialog settings-dialog"
          role="dialog"
          ref={initDrawer}
          aria-modal="true"
          aria-labelledby="settings-title"
          onPointerDown={event => startDrawerDrag(event, closeSettings)}
          >
          <div class="drawer-handle" />
          <div class="drawer-content">
          <div class="dialog-heading">
          <div>
          <h2 id="settings-title">Settings</h2>
          <p>Adjust sampling and chart performance.</p>
          </div>

          <button
          class="dialog-close"
          aria-label="Close settings"
          onClick={event => dismissDrawer(event, closeSettings)}
          >
          ×
          </button>
          </div>

          <label class="settings-field" for="sampling-rate">
          <span>
          <strong>Sampling rate</strong>
          <small>Global rate for connected sensors.</small>
          </span>
          <span class="settings-rate-input">
          <input
          id="sampling-rate"
          type="number"
          min="0.1"
          max="100"
          step="0.1"
          value={sampleRateHz()}
          disabled={recordings().some(recording => recording.running)}
          onChange={event =>
            changeSampleRate(event.currentTarget.value)
          }
          />
          <span>Hz</span>
          </span>
          </label>

          <label class="settings-field settings-toggle">
          <span>
          <strong>Performance mode</strong>
          <small>
          Throttle chart redraws and decimate displayed points.
          All readings are retained.
          </small>
          </span>
          <input
          type="checkbox"
          checked={performanceMode()}
          onChange={event => {
            setPerformanceMode(event.currentTarget.checked);
            scheduleChartUpdate();
          }}
          />
          </label>

          <label class="settings-field settings-toggle">
          <span>
          <strong>Auto-save recordings</strong>
          <small>
          Automatically save recordings to browser storage.
          </small>
          </span>
          <input
          type="checkbox"
          checked={autoSave()}
          onChange={event => setAutoSave(event.currentTarget.checked)}
          />
          </label>

          <label class="settings-field settings-toggle">
          <span>
          <strong>Light theme</strong>
          <small>
          Switch between light and dark colors.
          </small>
          </span>
          <input
          type="checkbox"
          checked={theme() === "light"}
          onChange={event =>
            setTheme(event.currentTarget.checked ? "light" : "dark")
          }
          />
          </label>
          </div>
          </section>
          </div>
          </Show>
          </aside>
          </>
  );
}
