// 第 25 轮回归测试：同一连接只处理一个请求。
// 服务端是 Connection: close 的一次一答模型，但旧实现处理完（或 handler
// 还在 await）时连接上再来数据（流水线第二请求、尾随字节、客户端重发），
// 会把 requestData 重新解析一遍、handler 再触发一次：远程输入消息重复
// 落进输入框，配对失败计数也翻倍。修法：请求一经派发/拒绝，该连接
// 后续 data 一律忽略。
import TCPHttpServer from "../tcpHttpServer";

jest.mock("@/utils/Logger", () => {
  const stub = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const mockLogger = { withTag: () => stub };
  return { __esModule: true, default: mockLogger, Logger: mockLogger };
});

jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(async () => ({
      type: "wifi",
      details: { ipAddress: "192.168.1.23" },
    })),
  },
}));

class FakeSocket {
  handlers = new Map<string, ((...args: any[]) => void)[]>();
  remoteAddress = "192.168.1.7";
  write = jest.fn();
  end = jest.fn();
  destroy = jest.fn();

  on(event: string, cb: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  emit(event: string, ...args: any[]) {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args);
    }
  }
}

type ConnectionHandler = (socket: FakeSocket) => void;

const mockCreateServer = jest.fn();
const mockListen = jest.fn((_opts: any, cb: () => void) => {
  cb();
});
const mockServerOn = jest.fn();
const mockServerClose = jest.fn();

jest.mock("react-native-tcp-socket", () => ({
  __esModule: true,
  default: {
    createServer: (...args: any[]) => mockCreateServer(...args),
  },
}));

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

describe("TCPHttpServer 第25轮：同连接只处理一个请求", () => {
  let server: TCPHttpServer;
  let connectionHandler: ConnectionHandler;
  let sockets: FakeSocket[];
  let handlerCalls: { method: string; url: string; body: string }[];

  beforeEach(() => {
    jest.clearAllMocks();
    sockets = [];
    handlerCalls = [];
    mockCreateServer.mockImplementation((handler: ConnectionHandler) => {
      connectionHandler = handler;
      return {
        listen: mockListen,
        on: mockServerOn,
        close: mockServerClose,
      };
    });
    server = new TCPHttpServer();
    type TestResponse = {
      statusCode: number;
      headers: { [key: string]: string };
      body: string;
    };
    server.setRequestHandler(async (req): Promise<TestResponse> => {
      handlerCalls.push({ method: req.method, url: req.url, body: req.body });
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "ok" }),
      };
    });
  });

  afterEach(() => {
    for (const s of sockets) {
      s.emit("close");
    }
    server.stop();
  });

  const connect = async () => {
    await server.start();
    const socket = new FakeSocket();
    sockets.push(socket);
    connectionHandler(socket);
    return socket;
  };

  it("响应后同连接再来完整请求：handler 不重复触发、响应只写一次", async () => {
    const socket = await connect();
    const body = JSON.stringify({ message: "HELLO" });
    const req =
      `POST /message HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    socket.emit("data", req);
    await flush();
    expect(handlerCalls).toHaveLength(1);
    expect(socket.end).toHaveBeenCalledTimes(1);

    // 客户端在收到 FIN 前又发了一遍（重发/流水线）：不许再处理
    socket.emit("data", req);
    await flush();
    expect(handlerCalls).toHaveLength(1);
    expect(socket.end).toHaveBeenCalledTimes(1);
  });

  it("handler 还在处理时尾随数据到达：不重复派发", async () => {
    const socket = await connect();
    const body = JSON.stringify({ message: "HELLO" });
    const req =
      `POST /message HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    socket.emit("data", req);
    // 不等 flush，紧接着尾随字节（模拟分包尾巴/流水线）
    socket.emit("data", req);
    await flush();
    expect(handlerCalls).toHaveLength(1);
    expect(socket.end).toHaveBeenCalledTimes(1);
  });
});
