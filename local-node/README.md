# Local node

Runs the private-mode model on the owner's PC with [Ollama](https://ollama.com). Tested on an RTX 2050 (4 GB) with 12 GB of RAM.

## Setup

1. Turn on Ollama's two memory savers, then restart Ollama:
   ```powershell
   setx OLLAMA_FLASH_ATTENTION 1
   setx OLLAMA_KV_CACHE_TYPE q8_0
   ```
2. Download the chosen 4B model at Q4 (see [MODELS.md](MODELS.md)) and give it the alias the Modelfile uses. Leave out any separate vision (`mmproj`) file, because it takes GPU memory we need:
   ```powershell
   ollama pull <model>
   ollama cp <model> companion-base
   ```
3. Build the model with our settings:
   ```powershell
   ollama create companion-local -f local-node/Modelfile
   ```
4. Load it, then check it. `ollama ps` must show **100% GPU** and a context of **8192**:
   ```powershell
   ollama run companion-local --think=false "hi"
   ollama ps
   ```

## Memory search
Private mode finds memories with a second, small model (274 MB). It runs on the processor, so it takes no GPU memory:

```
ollama pull nomic-embed-text
```

## When calling it from code
Always send `"think": false`. The model otherwise writes hidden reasoning before each reply, which makes it slow.

## If it is slow
- **Not 100% GPU, or it fails to load:** only about 0.4 to 0.7 GB of GPU memory is spare. Close games and other heavy apps.
- **The first load takes a minute or more:** this is normal when the model is not in memory yet. Later loads take a few seconds.
- **Slow only in the Ollama app:** use `companion-local`, or lower the app's context length to 8k.

Test results: [MODELS.md](MODELS.md)
