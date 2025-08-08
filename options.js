const $ = (id) => document.getElementById(id);

document.addEventListener("DOMContentLoaded", () => {
  chrome.storage.sync.get(
    {
      endpoint: "http://127.0.0.1:1234/v1/chat/completions",
      model: "gpt-oss-20b",
      temperature: 0.3,
      top_p: 0.9
    },
    (cfg) => {
      $("endpoint").value = cfg.endpoint;
      $("model").value = cfg.model;
      $("temperature").value = cfg.temperature;
      $("top_p").value = cfg.top_p;
    }
  );
});

$("save").addEventListener("click", () => {
  const endpoint = $("endpoint").value.trim();
  const model = $("model").value.trim();
  const temperature = parseFloat($("temperature").value);
  const top_p = parseFloat($("top_p").value);
  chrome.storage.sync.set({ endpoint, model, temperature, top_p }, () => {
    $("status").textContent = "Saved.";
    setTimeout(() => ($("status").textContent = ""), 1200);
  });
});
