#!/usr/bin/env python3
"""Abre a Busca de leads no navegador sem bloqueio de conexão.

Serve o index.html em http://localhost e repassa as consultas de /mr/
para a API pública https://minhareceita.org/ (dados abertos do CNPJ).
Uso: dois cliques no arquivo, ou `python3 iniciar.py`.
"""
import http.server
import os
import threading
import urllib.error
import urllib.request
import webbrowser

API = "https://minhareceita.org/"
PASTA = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PASTA, **kwargs)

    def do_GET(self):
        if not self.path.startswith("/mr/"):
            return super().do_GET()
        req = urllib.request.Request(
            API + self.path[len("/mr/"):],
            headers={"Accept": "application/json", "User-Agent": "busca-leads"},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                status, body = resp.status, resp.read()
        except urllib.error.HTTPError as err:
            status, body = err.code, err.read()
        except Exception as err:  # sem internet, tempo esgotado etc.
            status, body = 502, str(err).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def main():
    porta = int(os.environ.get("PORTA", "8000"))
    while True:
        try:
            srv = http.server.ThreadingHTTPServer(("127.0.0.1", porta), Handler)
            break
        except OSError:
            porta += 1
    url = f"http://localhost:{porta}/"
    print(f"Busca de leads aberta em {url}\nDeixe esta janela aberta. Para sair, feche-a ou aperte Ctrl+C.")
    if not os.environ.get("SEM_NAVEGADOR"):
        threading.Timer(0.5, webbrowser.open, [url]).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
