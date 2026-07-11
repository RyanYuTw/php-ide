#!/usr/bin/env python3
"""假 Xdebug（DBGp engine）：連上 IDE 的 9003，模擬 init → break → step 流程。

用法：先開 app 並開啟資料夾（IDE 開始監聽），再跑本腳本，
可在無 Xdebug 環境驗證除錯面板。以 FILE 環境變數指定中斷檔案。
"""
import base64
import os
import re
import socket
import sys

FILE = os.environ.get("FILE", os.path.abspath("fixtures/app/Models/User.php"))
PORT = int(os.environ.get("PORT", "9003"))


def frame(xml: str) -> bytes:
    data = xml.encode()
    return str(len(data)).encode() + b"\0" + data + b"\0"


def b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()


def response(txid: str, extra: str = "", command: str = "") -> bytes:
    return frame(
        f'<?xml version="1.0" encoding="UTF-8"?>'
        f'<response xmlns="urn:debugger_protocol_v1" command="{command}" '
        f'transaction_id="{txid}"{extra}'
    )


def main():
    sock = socket.create_connection(("127.0.0.1", PORT))
    sock.sendall(frame(
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<init xmlns="urn:debugger_protocol_v1" appid="mock" idekey="PHPSTORM" '
        f'fileuri="file://{FILE}" language="PHP" protocol_version="1.0"/>'
    ))
    print(f"已連線，宣告檔案 {FILE}")

    line = 14
    buf = b""
    while True:
        data = sock.recv(4096)
        if not data:
            print("IDE 斷線")
            return
        buf += data
        while b"\0" in buf:
            raw, _, buf = buf.partition(b"\0")
            cmd = raw.decode()
            txid = re.search(r"-i (\d+)", cmd).group(1)
            name = cmd.split()[0]
            print(f"← {cmd}")

            if name == "breakpoint_set":
                sock.sendall(response(txid, f' id="bp{txid}"/>', name))
            elif name in ("run", "step_over", "step_into", "step_out"):
                if name != "run":
                    line += 1
                sock.sendall(response(txid, ' status="break" reason="ok"/>', name))
            elif name == "stack_get":
                sock.sendall(frame(
                    f'<?xml version="1.0"?><response command="stack_get" transaction_id="{txid}">'
                    f'<stack level="0" type="file" where="getName" filename="file://{FILE}" lineno="{line}"/>'
                    f'<stack level="1" type="file" where="{{main}}" filename="file://{FILE}" lineno="30"/>'
                    f"</response>"
                ))
            elif name == "context_get":
                sock.sendall(frame(
                    f'<?xml version="1.0"?><response command="context_get" transaction_id="{txid}">'
                    f'<property name="$name" fullname="$name" type="string" encoding="base64">{b64("Ryan")}</property>'
                    f'<property name="$this" fullname="$this" type="object" classname="User">'
                    f'<property name="id" fullname="$this-&gt;id" type="int">7</property>'
                    f"</property></response>"
                ))
            elif name == "stop":
                sock.sendall(response(txid, ' status="stopped" reason="ok"/>', name))
                print("session 結束")
                sock.close()
                return
            else:
                sock.sendall(response(txid, "/>", name))


if __name__ == "__main__":
    try:
        main()
    except ConnectionRefusedError:
        print(f"連不上 127.0.0.1:{PORT}——先開 app 並開啟資料夾", file=sys.stderr)
        sys.exit(1)
