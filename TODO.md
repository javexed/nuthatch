# To do

Agents:

- **Signed releases.** checkd's release workflow signs the agent
  binaries with a project key, so that a site may trust official builds
  without signing them itself. If anyone wants it.

Assistant:

- **Ratings for larger GPUs.** Every rated model fits 8 GB, and none does
  well there. Pick candidates for 16, 24, 48 and 80+ GB from Ollama's
  library, bench them (with part on the CPU where the GPU is smaller), and
  add them to `model-ratings.json`, so a larger machine is told what to get.
