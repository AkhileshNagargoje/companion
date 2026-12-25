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

## Link to the Worker
The Worker reaches this PC through [Workers VPC](https://developers.cloudflare.com/workers-vpc/) and a Cloudflare Tunnel. The PC gets no public address, and only Workers in our own Cloudflare account can use the link. It is free while Workers VPC is in beta, and needs no domain.

Set it up once:
```powershell
npx wrangler tunnel create companion-pc
npx wrangler vpc service create companion-pc --type http --tunnel-id <TUNNEL_ID> --ipv4 127.0.0.1 --http-port 11434
```

Turn it on (Ctrl+C turns it off):
```powershell
npx wrangler tunnel run <TUNNEL_ID>
```

In the Worker's config, bind the service as `LOCAL_NODE`. `npx wrangler vpc service list` shows its ID:
```jsonc
"vpc_services": [{ "binding": "LOCAL_NODE", "service_id": "<SERVICE_ID>", "remote": true }]
```

In the Worker:
```ts
createLocalNode({ url: "http://localhost:11434", chatModel, embedModel, fetch: (url, init) => env.LOCAL_NODE.fetch(url, init) })
```

- **Keep the default port of Ollama closed to others:** leave `OLLAMA_HOST` unset, so it listens on this PC only.
- **With the link or the PC off,** calls fail in about a second with `ModelUnavailable("offline")`.
- **The tunnel token is a secret.** Anyone who has it can pose as this PC and receive private chats.

## When calling it from code
Always send `"think": false`. The model otherwise writes hidden reasoning before each reply, which makes it slow.

## If it is slow
- **Not 100% GPU, or it fails to load:** only about 0.4 to 0.7 GB of GPU memory is spare. Close games and other heavy apps.
- **The first load takes a minute or more:** this is normal when the model is not in memory yet. Later loads take a few seconds.
- **Slow only in the Ollama app:** use `companion-local`, or lower the app's context length to 8k.

Test results: [MODELS.md](MODELS.md)
