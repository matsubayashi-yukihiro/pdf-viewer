"""Optional two-request local test adapter for a pre-downloaded SmolVLM checkpoint."""

import base64
import io
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

import torch
from PIL import Image
from transformers import AutoModelForVision2Seq, AutoProcessor

torch.set_num_threads(4)
processor = AutoProcessor.from_pretrained(sys.argv[1], local_files_only=True)
model = AutoModelForVision2Seq.from_pretrained(
    sys.argv[1],
    local_files_only=True,
    torch_dtype=torch.float32,
    use_safetensors=True,
    attn_implementation="sdpa",
).eval()


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        images = []
        for message in body["messages"]:
            if isinstance(message["content"], str):
                continue
            for part in message["content"]:
                if part["type"] == "image_url":
                    data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                    images.append(Image.open(io.BytesIO(data)).convert("RGB"))
                    part.clear()
                    part["type"] = "image"
        assert len(images) == 1
        text = processor.apply_chat_template(
            body["messages"], add_generation_prompt=True, tokenize=False
        )
        inputs = processor(text=text, images=images, return_tensors="pt")
        with torch.inference_mode():
            result = model.generate(**inputs, max_new_tokens=52, do_sample=False)
        answer = processor.batch_decode(
            result[:, inputs.input_ids.shape[1] :], skip_special_tokens=True
        )[0]
        print(images[0].size, answer, flush=True)
        data = json.dumps(
            {"choices": [{"message": {"role": "assistant", "content": answer}}]}
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


with HTTPServer(("127.0.0.1", 18858), Handler) as server:
    print("ready", flush=True)
    server.timeout = 180
    for _ in range(2):
        server.handle_request()
