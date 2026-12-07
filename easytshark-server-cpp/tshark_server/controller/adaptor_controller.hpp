//
// Created by xuanyuan on 2024/12/25.
//

#ifndef TSHARK_SERVER_ADAPTOR_CONTROLLER_HPP
#define TSHARK_SERVER_ADAPTOR_CONTROLLER_HPP
#include "base_controller.hpp"

// 网卡相关的接口
class AdaptorController : public BaseController {
public:
    AdaptorController(httplib::Server &server, TSharkManager &tsharkManager)
        :BaseController(server, tsharkManager)
    {
    }

    virtual void registerRoute() {

        __server.Get("/api/getWorkStatus", [this](const httplib::Request& req, httplib::Response& res) {
            getWorkStatus(req, res);
            });

        __server.Get("/api/getEnvironmentStatus", [this](const httplib::Request& req, httplib::Response& res) {
            getEnvironmentStatus(req, res);
            });

        __server.Post("/api/startCapture", [this](const httplib::Request& req, httplib::Response& res) {
            startCapture(req, res);
            });

        __server.Post("/api/stopCapture", [this](const httplib::Request& req, httplib::Response& res) {
            stopCapture(req, res);
            });

        __server.Get("/api/startMonitorAdaptersFlowTrend", [this](const httplib::Request& req, httplib::Response& res) {
            startMonitorAdaptersFlowTrend(req, res);
            });

        __server.Get("/api/stopMonitorAdaptersFlowTrend", [this](const httplib::Request& req, httplib::Response& res) {
            stopMonitorAdaptersFlowTrend(req, res);
            });

        __server.Get("/api/getAdaptersFlowTrendData", [this](const httplib::Request& req, httplib::Response& res) {
            getAdaptersFlowTrendData(req, res);
            });
    }

    // 获取工作状态
    void getWorkStatus(const httplib::Request& req, httplib::Response& res) {
        try {
            WORK_STATUS workStatus = __tsharkManager.getWorkStatus();
            rapidjson::Document resDoc;
            rapidjson::Document::AllocatorType& allocator = resDoc.GetAllocator();
            resDoc.SetObject();
            resDoc.AddMember("workStatus", workStatus, allocator);
            sendJsonResponse(res, resDoc);
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 获取环境与采集能力状态（不触发任何系统提权弹窗）
    void getEnvironmentStatus(const httplib::Request& req, httplib::Response& res) {
        try {
            auto runAndCapture = [](const std::string& cmd) -> std::string {
                std::string output;
                FILE* pipe = ProcessUtil::PopenEx(cmd);
                if (!pipe) {
                    return output;
                }
                char buffer[1024];
                while (fgets(buffer, sizeof(buffer), pipe) != nullptr) {
                    output += buffer;
                }
                fclose(pipe);
                return output;
            };

            auto runAndCaptureArgs = [&](const std::vector<std::string>& args) -> std::string {
#ifdef _WIN32
                std::string cmd;
                for (size_t i = 0; i < args.size(); ++i) {
                    if (i > 0) cmd += ' ';
                    std::string escaped;
                    for (char c : args[i]) {
                        if (c == '"') escaped += "\\\"";
                        else escaped += c;
                    }
                    cmd += "\"" + escaped + "\"";
                }
                return runAndCapture(cmd);
#else
                std::string output;
                FILE* pipe = ProcessUtil::PopenArgs(args);
                if (!pipe) {
                    return output;
                }
                char buffer[1024];
                while (fgets(buffer, sizeof(buffer), pipe) != nullptr) {
                    output += buffer;
                }
                fclose(pipe);
                return output;
#endif
            };

            auto trimStr = [](std::string s) -> std::string {
                while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' ' || s.back() == '\t')) {
                    s.pop_back();
                }
                size_t start = 0;
                while (start < s.size() && (s[start] == ' ' || s[start] == '\t')) {
                    ++start;
                }
                return s.substr(start);
            };

            // 1. 解析 tshark 可执行文件路径
            std::string configured = __tsharkManager.getTsharkPath();
            if (configured.size() >= 2 && configured.front() == '"' && configured.back() == '"') {
                configured = configured.substr(1, configured.size() - 2);
            }

            std::string resolvedPath;
            if (!configured.empty() && (configured.find('/') != std::string::npos || configured.find('\\') != std::string::npos)) {
                if (MiscUtil::fileExists(configured)) {
                    resolvedPath = configured;
                }
            }

            if (resolvedPath.empty()) {
#ifdef _WIN32
                std::string whereOut = runAndCapture("where tshark 2>nul");
                std::istringstream iss(whereOut);
                std::string firstLine;
                if (std::getline(iss, firstLine)) {
                    firstLine = trimStr(firstLine);
                    if (!firstLine.empty() && MiscUtil::fileExists(firstLine)) {
                        resolvedPath = firstLine;
                    }
                }
                if (resolvedPath.empty() && MiscUtil::fileExists("C:\\Program Files\\Wireshark\\tshark.exe")) {
                    resolvedPath = "C:\\Program Files\\Wireshark\\tshark.exe";
                }
#else
                std::string whichOut = trimStr(runAndCapture("which tshark 2>/dev/null"));
                if (!whichOut.empty() && MiscUtil::fileExists(whichOut)) {
                    resolvedPath = whichOut;
                } else {
                    const char* fallbacks[] = {
                        "/usr/bin/tshark",
                        "/usr/local/bin/tshark",
                        "/opt/homebrew/bin/tshark",
                        "/Applications/Wireshark.app/Contents/MacOS/tshark"
                    };
                    for (const char* cand : fallbacks) {
                        if (MiscUtil::fileExists(cand)) {
                            resolvedPath = cand;
                            break;
                        }
                    }
                }
#endif
            }

            bool tsharkInstalled = false;
            std::string tsharkVersion;
            if (!resolvedPath.empty()) {
                std::string verOut = runAndCaptureArgs({resolvedPath, "--version"});
                std::istringstream iss(verOut);
                std::string firstLine;
                if (std::getline(iss, firstLine)) {
                    firstLine = trimStr(firstLine);
                    if (firstLine.find("TShark") != std::string::npos || firstLine.find("Wireshark") != std::string::npos) {
                        tsharkInstalled = true;
                        tsharkVersion = firstLine;
                    }
                }
            }

            // 2. 检测非提权实时抓包能力
            bool canLiveCapture = false;
            std::string captureCapabilityReason;
            if (!tsharkInstalled) {
                resolvedPath.clear();
                captureCapabilityReason = "tshark is not installed or not found in PATH";
            } else {
                std::string listOut = runAndCaptureArgs({resolvedPath, "-D"});
                bool hasPermissionError =
                    (listOut.find("permission") != std::string::npos ||
                     listOut.find("Permission") != std::string::npos ||
                     listOut.find("denied") != std::string::npos ||
                     listOut.find("ChmodBPF") != std::string::npos);

                bool hasInterface = false;
                std::istringstream iss(listOut);
                std::string line;
                while (std::getline(iss, line)) {
                    line = trimStr(line);
                    if (line.size() >= 3 && std::isdigit(static_cast<unsigned char>(line[0])) && line.find(". ") != std::string::npos) {
                        hasInterface = true;
                        break;
                    }
                }

                if (hasInterface && !hasPermissionError) {
                    canLiveCapture = true;
                    captureCapabilityReason = "Live capture available";
                } else {
#ifdef __APPLE__
                    captureCapabilityReason = "Live capture unavailable without BPF permissions (install Wireshark ChmodBPF)";
#elif defined(_WIN32)
                    captureCapabilityReason = "Live capture unavailable (check Npcap driver and non-admin capture settings)";
#else
                    captureCapabilityReason = "Live capture unavailable without packet capture permissions (add user to wireshark group or grant dumpcap capabilities)";
#endif
                }
            }

            std::string mode = (tsharkInstalled && canLiveCapture) ? "full" : "offline-only";

            rapidjson::Document resDoc;
            rapidjson::Document::AllocatorType& allocator = resDoc.GetAllocator();
            resDoc.SetObject();
            resDoc.AddMember("tsharkInstalled", tsharkInstalled, allocator);
            resDoc.AddMember("tsharkPath", rapidjson::Value(resolvedPath.c_str(), allocator), allocator);
            resDoc.AddMember("tsharkVersion", rapidjson::Value(tsharkVersion.c_str(), allocator), allocator);
            resDoc.AddMember("canLiveCapture", canLiveCapture, allocator);
            resDoc.AddMember("captureCapabilityReason", rapidjson::Value(captureCapabilityReason.c_str(), allocator), allocator);
            resDoc.AddMember("mode", rapidjson::Value(mode.c_str(), allocator), allocator);
            sendJsonResponse(res, resDoc);
        }
        catch (const std::exception& e) {
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 开始抓包
    void startCapture(const httplib::Request& req, httplib::Response& res) {
        try {
            if (req.body.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 检查当前状态是否允许抓包
            if (__tsharkManager.getWorkStatus() != STATUS_IDLE) {
                return sendErrorResponse(res, ERROR_STATUS_WRONG);
            }

            // 使用 RapidJSON 解析 JSON
            rapidjson::Document doc;
            if (doc.Parse(req.body.c_str()).HasParseError()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 提取网卡名称
            if (!doc.HasMember("adapterName")) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }
            std::string adapterName = doc["adapterName"].GetString();
            if (adapterName.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 开始抓包
            if (__tsharkManager.startCapture(adapterName)) {
                sendSuccessResponse(res);
            }
            else {
                sendErrorResponse(res, ERROR_TSHARK_WRONG);
            }
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 停止抓包
    void stopCapture(const httplib::Request& req, httplib::Response& res) {
        try {
            if (__tsharkManager.getWorkStatus() == STATUS_CAPTURING) {
                __tsharkManager.stopCapture();
                sendSuccessResponse(res);
            }
            else {
                sendErrorResponse(res, ERROR_STATUS_WRONG);
            }
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 开始监控网卡流量
    void startMonitorAdaptersFlowTrend(const httplib::Request& req, httplib::Response& res) {
        try {
            if (__tsharkManager.getWorkStatus() == STATUS_IDLE) {
                __tsharkManager.startMonitorAdaptersFlowTrend();
                sendSuccessResponse(res);
            }
            else if (__tsharkManager.getWorkStatus() == STATUS_MONITORING) {
                sendSuccessResponse(res);
            }
            else {
                sendErrorResponse(res, ERROR_STATUS_WRONG);
            }
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }


    // 停止监控网卡流量
    void stopMonitorAdaptersFlowTrend(const httplib::Request& req, httplib::Response& res) {
        try {
            if (__tsharkManager.getWorkStatus() == STATUS_MONITORING) {
                __tsharkManager.stopMonitorAdaptersFlowTrend();
                sendSuccessResponse(res);
            }
            else {
                sendErrorResponse(res, ERROR_SUCCESS);
            }
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 获取网卡流量数据
    void getAdaptersFlowTrendData(const httplib::Request& req, httplib::Response& res) {

        try {
            std::map<std::string, std::map<long, long>> flowTrendData;
            __tsharkManager.getAdaptersFlowTrendData(flowTrendData);

            // 做一下排序，把有数据的网卡放到前面
            std::vector<std::pair<std::string, std::map<long, long>>> flowTrendDataList1;
            std::vector<std::pair<std::string, std::map<long, long>>> flowTrendDataList2;
            for (const auto &adaptorItem : flowTrendData) {
                for (const auto &timeItem : adaptorItem.second) {
                    if (timeItem.second != 0) {
                        flowTrendDataList1.push_back(adaptorItem);
                        break;
                    }
                }
                flowTrendDataList2.push_back(adaptorItem);
            }
            flowTrendDataList1.insert(flowTrendDataList1.end(), flowTrendDataList2.begin(), flowTrendDataList2.end());

            rapidjson::Document resDoc;
            rapidjson::Document::AllocatorType& allocator = resDoc.GetAllocator();
            resDoc.SetObject();

            // 添加 "code" 和 "msg"
            resDoc.AddMember("code", ERROR_SUCCESS, allocator);
            resDoc.AddMember("msg", rapidjson::Value(TSharkError::getErrorMsg(ERROR_SUCCESS).c_str(), allocator), allocator);

            // 构建 "data"
            rapidjson::Value dataObject(rapidjson::kObjectType);
            for (const auto &adaptorItem : flowTrendDataList1) {
                rapidjson::Value adaptorDataList(rapidjson::kArrayType);
                for (const auto &timeItem : adaptorItem.second) {
                    rapidjson::Value timeObj(rapidjson::kObjectType);
                    timeObj.AddMember("time", (unsigned int)timeItem.first, allocator);
                    timeObj.AddMember("bytes", (unsigned int)timeItem.second, allocator);
                    adaptorDataList.PushBack(timeObj, allocator);
                }

                dataObject.AddMember(rapidjson::StringRef(adaptorItem.first.c_str()), adaptorDataList, allocator);
            }

            resDoc.AddMember("data", dataObject, allocator);

            // 序列化为 JSON 字符串
            rapidjson::StringBuffer buffer;
            rapidjson::Writer<rapidjson::StringBuffer> writer(buffer);
            resDoc.Accept(writer);

            // 设置响应内容
            res.set_content(buffer.GetString(), "application/json");
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }
};

#endif //TSHARK_SERVER_ADAPTOR_CONTROLLER_HPP
