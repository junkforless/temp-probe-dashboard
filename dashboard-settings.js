// Dashboard presentation only. Edit on the web server and reload the page.
// Probe names and delta definitions continue to come from MQTT metadata.
window.TEMP_PROBE_DASHBOARD = {
  temperatureDecimals: 0,
  defaultGraphHours: 6, // 1, 6, 24, or 168 (7 days)
  showMqttSettings: false,
  // Show each probe independently. This test deployment uses A and B.
  probes: { a: true, b: true, c: false, d: false, e: false, f: false, g: false, h: false },
  trend: {
    enabled: true,
    windowMinutes: 15,
    stableThreshold: 1, // °F change over the selected window
    rapidThreshold: 5,
    showTemperatureChange: true,
    warmingColor: "#EF6464",
    coolingColor: "#64A5FF",
    stableColor: "#9CA3AF"
  }
};
