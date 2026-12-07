#if defined(__unix__) || defined(__APPLE__)
#include <unistd.h>
#include <sys/stat.h>
#endif
#include <atomic>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <limits>
#include <thread>
#include <vector>
#include "tshark_manager.h"
#include "misc_util.hpp"
#include "third_library/ip2region/ip2region_util.h"
#include "third_library/httplib/httplib.h"
#include "third_library/loguru/loguru.hpp"
#include "tshark_api.hpp"
#include "guid_util.hpp"
#include "tshark_crash_handler.hpp"

void InitLog(int argc, char* argv[]) {
    // 确保日志目录存在
    MiscUtil::createDirectory(MiscUtil::getDefaultDataDir() + "logs");

    // 初始化 Loguru
    loguru::init(argc, argv);

    // 设置日志文件路径
    loguru::add_file(MiscUtil::getLogNameByCurrentTimestamp().c_str(), loguru::Append, loguru::Verbosity_MAX);
}

TSharkManager* g_managerPtr = nullptr;
std::atomic<bool> g_shutdownRequested(false);

#ifdef _WIN32
// Windows异常处理函数
LONG WINAPI CrashHandler_Win(EXCEPTION_POINTERS* pExceptionPointers) {

    LOG_F(ERROR, "程序发生了异常:%d，即将退出", pExceptionPointers->ExceptionRecord->ExceptionCode);

    // 崩溃时，仅关闭本进程派生的子进程
    ProcessUtil::KillTrackedChildren();

    _exit(1);

    return EXCEPTION_EXECUTE_HANDLER;
}

BOOL WINAPI ConsoleCtrlHandler_Win(DWORD ctrlType) {
    switch (ctrlType) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_shutdownRequested.store(true);
            return TRUE;
        default:
            return FALSE;
    }
}
#else
void ShutdownHandler_Unix(int /*signum*/) {
    g_shutdownRequested.store(true);
}

// 信号处理函数（只允许调用异步信号安全的函数）
void CrashHandler_Unix(int signum) {
    // 先关闭本进程派生的子进程（异步信号安全），避免 WriteCoreDump 异常时漏杀
    ProcessUtil::KillTrackedChildren();

    // 生成dump文件
    TsharkCrashHandler::WriteCoreDump();

    // 直接退出，不调用标准库函数
    _exit(1);
}

void SetupSignalHandlers() {
    struct sigaction crashSa;
    memset(&crashSa, 0, sizeof(crashSa));
    crashSa.sa_handler = CrashHandler_Unix;
    sigemptyset(&crashSa.sa_mask);

    // 注册几个常见的致命信号
    sigaction(SIGSEGV, &crashSa, NULL);
    sigaction(SIGABRT, &crashSa, NULL);
    sigaction(SIGFPE,  &crashSa, NULL);
    sigaction(SIGBUS,  &crashSa, NULL);

    // 注册优雅退出信号
    struct sigaction termSa;
    memset(&termSa, 0, sizeof(termSa));
    termSa.sa_handler = ShutdownHandler_Unix;
    sigemptyset(&termSa.sa_mask);
    sigaction(SIGINT,  &termSa, NULL);
    sigaction(SIGTERM, &termSa, NULL);

    // 处理SIGCHLD消息，防止子进程变成僵尸进程并释放 trackedChildPids 槽位
    struct sigaction chldSa;
    memset(&chldSa, 0, sizeof(chldSa));
    chldSa.sa_handler = [](int /*signum*/) {
        int savedErrno = errno;
        int status = 0;
        pid_t reaped = 0;
        while ((reaped = waitpid(-1, &status, WNOHANG)) > 0) {
            ProcessUtil::UnregisterChildPid(reaped);
        }
        errno = savedErrno;
    };
    sigemptyset(&chldSa.sa_mask);
    chldSa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
    sigaction(SIGCHLD, &chldSa, NULL);
}

#endif

static bool parseStrictInt(const std::string& str, long long minVal, long long maxVal, long long& outVal) {
    if (str.empty()) {
        return false;
    }
    for (char c : str) {
        if (c < '0' || c > '9') {
            return false;
        }
    }
    errno = 0;
    char* endPtr = nullptr;
    long long val = std::strtoll(str.c_str(), &endPtr, 10);
    if (errno == ERANGE || endPtr == str.c_str() || *endPtr != '\0') {
        return false;
    }
    if (val < minVal || val > maxVal) {
        return false;
    }
    outVal = val;
    return true;
}

int main(int argc, char* argv[]) {

    setlocale(LC_ALL, "zh_CN.UTF8");

    // 先解析命令行参数，确保 --data_dir / --resource_dir 在初始化日志之前生效
    int port = 9122;
    PID_T pid = 0;
    std::string tsharkPath;
    std::string dataDir;
    std::string resourceDir;
    bool singleton = false;

    for (int i = 1; i < argc; i++) {
        std::string arg = argv[i];
        if (arg.rfind("--uipid=", 0) == 0) {
            std::string val = arg.substr(8);
            auto spacePos = val.find(' ');
            if (spacePos != std::string::npos) {
                val = val.substr(0, spacePos);
            }
            if (!val.empty()) {
                long long parsedPid = 0;
                if (!parseStrictInt(val, 0, std::numeric_limits<int>::max(), parsedPid)) {
                    std::cerr << "Invalid --uipid value '" << val << "': expected non-negative integer" << std::endl;
                    return 1;
                }
                pid = static_cast<PID_T>(parsedPid);
            }
        } else if (arg.rfind("--tshark_path=", 0) == 0) {
            tsharkPath = arg.substr(14);
        } else if (arg.rfind("--port=", 0) == 0) {
            std::string portStr = arg.substr(7);
            long long parsedPort = 0;
            if (!parseStrictInt(portStr, 0, 65535, parsedPort)) {
                std::cerr << "Invalid --port value '" << portStr << "': expected integer in range 0..65535" << std::endl;
                return 1;
            }
            port = static_cast<int>(parsedPort);
        } else if (arg.rfind("--data_dir=", 0) == 0) {
            dataDir = arg.substr(11);
        } else if (arg.rfind("--resource_dir=", 0) == 0) {
            resourceDir = arg.substr(15);
        } else if (arg.rfind("--max_upload_bytes=", 0) == 0) {
            std::string maxStr = arg.substr(19);
            long long parsedMax = 0;
            if (!parseStrictInt(maxStr, 1, std::numeric_limits<long long>::max(), parsedMax)) {
                std::cerr << "Invalid --max_upload_bytes value '" << maxStr << "': expected positive integer" << std::endl;
                return 1;
            }
            MiscUtil::setMaxUploadBytes(static_cast<size_t>(parsedMax));
        } else if (arg == "--singleton") {
            singleton = true;
        }
    }

    if (!dataDir.empty()) {
        MiscUtil::setDefaultDataDir(dataDir);
    }
    if (!resourceDir.empty()) {
        MiscUtil::setResourceDir(resourceDir);
    }

    InitLog(argc, argv);

    // 单例检查（仅在显式指定 --singleton 时启用）
    if (singleton && !ProcessUtil::IsSingleton()) {
        LOG_F(ERROR, "目前只支持同时运行一个EasyTshark程序");
        return 0;
    }

#ifdef _WIN32
    SetUnhandledExceptionFilter(CrashHandler_Win);
    SetConsoleCtrlHandler(ConsoleCtrlHandler_Win, TRUE);
#else
    // 安装信号处理函数，当进程异常退出时，让相关子进程也能退出
    SetupSignalHandlers();
#endif

    LOG_F(INFO, "=== 解析命令行参数 ===");
    LOG_F(INFO, "argc = %d, port = %d, uipid = %d, singleton = %s", argc, port, static_cast<int>(pid), singleton ? "true" : "false");
    for (int i = 0; i < argc; i++) {
        LOG_F(INFO, "argv[%d]: %s", i, argv[i]);
    }

    if (pid != 0 && !ProcessUtil::isProcessRunning(pid)) {
        LOG_F(ERROR, "UI进程不存在，tshark_server将退出");
        return -1;
    }

    if (tsharkPath.empty()) {
        LOG_F(INFO, "未提供 --tshark_path 参数，将使用默认路径或系统 PATH");
    }

    // 确定 tshark 路径
    std::string tsharkBinPath;
    if (!tsharkPath.empty()) {
        // 使用用户提供的路径
        tsharkBinPath = tsharkPath;
        // 确保路径以斜杠结尾
        if (tsharkBinPath.back() != '/' && tsharkBinPath.back() != '\\') {
            tsharkBinPath += "/";
        }
        LOG_F(INFO, "使用用户指定的 TShark 路径: %s", tsharkBinPath.c_str());
    } else {
        // 优先检查内置路径，若不存在则回退到系统 PATH
        std::string currentExePath = ProcessUtil::getExecutableDir();
        std::string bundledDir = currentExePath + "tshark/bin/";
#ifdef _WIN32
        std::string bundledBin = bundledDir + "tshark.exe";
#else
        std::string bundledBin = bundledDir + "tshark";
#endif
        if (MiscUtil::fileExists(bundledBin)) {
            tsharkBinPath = bundledDir;
            LOG_F(INFO, "使用内置 TShark 路径: %s", tsharkBinPath.c_str());
        } else {
            tsharkBinPath = "";
            LOG_F(INFO, "未找到内置 TShark，将使用系统 PATH");
        }
    }

    LOG_F(INFO, "=== 初始化 TSharkManager ===");
    TSharkManager manager(tsharkBinPath);
    g_managerPtr = &manager;

    httplib::Server server;
    const size_t maxUploadBytes = MiscUtil::getMaxUploadBytes();
    const size_t multipartOverhead = 1024ULL * 1024ULL;
    const size_t payloadLimit = (maxUploadBytes <= std::numeric_limits<size_t>::max() - multipartOverhead)
        ? (maxUploadBytes + multipartOverhead)
        : std::numeric_limits<size_t>::max();
    server.set_payload_max_length(payloadLimit);
    std::vector<std::string> allowOriginList = {"http://localhost:3000", "http://127.0.0.1:3000", "tauri://localhost", "http://tauri.localhost"};
    server.Options(".*", [&allowOriginList](const httplib::Request& req, httplib::Response& res) {
        // 检查 Origin 是否在允许列表中
        std::string origin = req.get_header_value("Origin");
        auto it = std::find(allowOriginList.begin(), allowOriginList.end(), origin);
        if (it != allowOriginList.end()) {
            res.set_header("Access-Control-Allow-Origin", origin);
        }
        res.set_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS, DELETE, PUT");
        res.set_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
        res.set_header("Access-Control-Allow-Credentials", "true");
        res.status = 200;
    });

    server.set_pre_routing_handler([](const httplib::Request &req, httplib::Response &res) {
        // 提取分页参数
        PageAndOrder* pageAndOrder = PageHelper::getPageAndOrder();
        pageAndOrder->pageNum = BaseController::getIntParam(req, "pageNum", 1);
        pageAndOrder->pageSize = BaseController::getIntParam(req, "pageSize", 100);
        pageAndOrder->orderBy = BaseController::getStringParam(req, "orderBy", "");
        pageAndOrder->descOrAsc = BaseController::getStringParam(req, "descOrAsc", "asc");
        return httplib::Server::HandlerResponse::Unhandled;
    });

    server.set_post_routing_handler([&allowOriginList](const httplib::Request &req, httplib::Response &res) {

        if (req.method != "OPTIONS") {
            // 检查 Origin 是否在允许列表中
            std::string origin = req.get_header_value("Origin");
            auto it = std::find(allowOriginList.begin(), allowOriginList.end(), origin);
            if (it != allowOriginList.end()) {
                res.set_header("Access-Control-Allow-Origin", origin);
            }
            res.set_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS, DELETE, PUT");
            res.set_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
            res.set_header("Access-Control-Allow-Credentials", "true");
        }

        // 打印请求日志
        LOG_F(INFO, "After HTTP Request: IP = %s, Method = %s, Path = %s", req.remote_addr.c_str(), req.method.c_str(), req.path.c_str());

        // 重置分页参数
        PageAndOrder* pageAndOrder = PageHelper::getPageAndOrder();
        pageAndOrder->reset();
    });

    // 初始化API接口
    TSharkAPI tsharkAPI;
    tsharkAPI.init(server, manager);

    // 绑定端口（支持 --port=0 动态分配临时端口）
    int boundPort = -1;
    if (port == 0) {
        boundPort = server.bind_to_any_port("127.0.0.1");
    } else {
        if (server.bind_to_port("127.0.0.1", port)) {
            boundPort = port;
        }
    }
    if (boundPort <= 0) {
#ifdef _WIN32
        int error = WSAGetLastError();
        LOG_F(ERROR, "绑定端口失败: %d", error);
#else
        LOG_F(ERROR, "绑定端口失败: %d", errno);
#endif
        return 1;
    }

    LOG_F(INFO, "tshark_server is running on http://127.0.0.1:%d", boundPort);
    std::cout << "EASYTSHARK_PORT=" << boundPort << "\n" << std::flush;

    // 在另一个线程中启动HTTP服务
    std::thread serverThread([&]() {
        if (!server.listen_after_bind()) {
            LOG_F(INFO, "HTTP服务已停止");
        }
    });

    // 若 stdin 是管道或 socket（例如由父进程监督），监听 EOF 以触发优雅退出
#if defined(__unix__) || defined(__APPLE__)
    struct stat stdinStat{};
    if (fstat(STDIN_FILENO, &stdinStat) == 0 && (S_ISFIFO(stdinStat.st_mode) || S_ISSOCK(stdinStat.st_mode))) {
        std::thread stdinWatcher([]() {
            char buf[64];
            while (!g_shutdownRequested.load()) {
                ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
                if (n <= 0) {
                    if (n < 0 && errno == EINTR) {
                        continue;
                    }
                    g_shutdownRequested.store(true);
                    break;
                }
            }
        });
        stdinWatcher.detach();
    }
#endif

    // 等待退出信号、stdin EOF 或 UI 进程退出
    int uiCheckTicks = 0;
    while (!g_shutdownRequested.load()) {
        if (pid != 0 && ++uiCheckTicks >= 50) {
            uiCheckTicks = 0;
            if (!ProcessUtil::isProcessRunning(pid)) {
                LOG_F(INFO, "检测到UI进程已退出");
                break;
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }

    // 优雅关闭 HTTP 服务与子进程
    server.stop();
    if (serverThread.joinable()) {
        serverThread.join();
    }

    // 如果还在抓包或者监控网卡流量，将其关闭
    manager.reset();
    ProcessUtil::KillTrackedChildren();

    LOG_F(INFO, "tshark_server 已退出");

    return 0;
}


/*
int64_t GetUnixTimestampMs() {
    static LARGE_INTEGER s_freq = {};
    static LARGE_INTEGER s_startCounter = {};
    static int64_t s_startUnixMs = 0;

    if (s_freq.QuadPart == 0) {
        QueryPerformanceFrequency(&s_freq);
        QueryPerformanceCounter(&s_startCounter);

        FILETIME ft;
        GetSystemTimeAsFileTime(&ft);
        ULARGE_INTEGER uli;
        uli.LowPart = ft.dwLowDateTime;
        uli.HighPart = ft.dwHighDateTime;

        // FILETIME: 1601-01-01 到现在，单位 100ns
        // 转成 1970 UNIX epoch 毫秒
        s_startUnixMs = (uli.QuadPart / 10000ULL) - 11644473600000ULL;
    }

    LARGE_INTEGER nowCounter;
    QueryPerformanceCounter(&nowCounter);

    int64_t delta = (nowCounter.QuadPart - s_startCounter.QuadPart) * 1000LL / s_freq.QuadPart;

    return s_startUnixMs + delta;
}

#include "network_stats_util.hpp"

int main() {

    setlocale(LC_ALL, "zh_CN.UTF8");

    int64_t t1 = GetUnixTimestampMs();
    printf("t1 = %lld\n", t1);

    std::map<std::string, NetworkCounters> data = NetworkStatsUtil::getSnapshot();

    int64_t t2 = GetUnixTimestampMs();
    printf("t2 = %lld\n", t2);
    printf("delta = %lld\n", t2 - t1);

    for (auto item : data) {
        printf("%s\tin_bytes=%d\tout_bytes=%d\n", item.first.c_str(), item.second.ibytes, item.second.obytes);
    }

    return 0;
}
*/