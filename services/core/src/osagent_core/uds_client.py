import struct
import json
import socket
import logging
from typing import Optional, Dict, Any

logger = logging.getLogger(__name__)


class UDSClient:
    def __init__(self, socket_path: str):
        self.socket_path = socket_path

    def send_request(self, msg_type: int, payload: dict) -> Optional[dict]:
        sock = None
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(self.socket_path)

            msg = {"type": msg_type, "payload": payload}
            msg_data = json.dumps(msg).encode()

            length = struct.pack(">I", len(msg_data))
            sock.sendall(length + msg_data)

            resp_length_data = sock.recv(4)
            if not resp_length_data:
                return None

            resp_length = struct.unpack(">I", resp_length_data)[0]
            resp_data = b""
            while len(resp_data) < resp_length:
                chunk = sock.recv(resp_length - len(resp_data))
                if not chunk:
                    break
                resp_data += chunk

            resp_msg = json.loads(resp_data.decode())
            payload = resp_msg["payload"]
            if isinstance(payload, str):
                return json.loads(payload)
            return payload

        except Exception as e:
            logger.error(f"UDS request failed: {e}")
            return None
        finally:
            if sock:
                sock.close()

    def evaluate_policy(self, request: dict) -> Optional[dict]:
        return self.send_request(1, request)

    def execute_command(self, request: dict) -> Optional[dict]:
        return self.send_request(3, request)
