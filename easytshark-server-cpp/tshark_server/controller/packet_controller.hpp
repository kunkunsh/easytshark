//
// Created by xuanyuan on 2024/12/6.
//

#ifndef TSHARK_SERVER_PACKET_CONTROLLER_HPP
#define TSHARK_SERVER_PACKET_CONTROLLER_HPP
#include "base_controller.hpp"
#include "tshark_translate.hpp"
#include "tshark_filter.hpp"
#include <cstdio>
#include <fstream>

// 数据包相关的接口
class PacketController : public BaseController {
public:
    PacketController(httplib::Server &server, TSharkManager &tsharkManager)
        :BaseController(server, tsharkManager)
    {
    }

    virtual void registerRoute() {
        __server.Get("/api/getFilterFieldList", [this](const httplib::Request& req, httplib::Response& res) {
            getFilterFieldList(req, res);
        });

        __server.Post("/api/analysisFile", [this](const httplib::Request& req, httplib::Response& res) {
            analysisiFile(req, res);
        });

        __server.Post("/api/uploadAndAnalysis", [this](const httplib::Request& req, httplib::Response& res) {
            uploadAndAnalysis(req, res);
        });

        __server.Get("/api/getHistoryFileList", [this](const httplib::Request& req, httplib::Response& res) {
            getHistoryFileList(req, res);
        });

        __server.Post("/api/getPacketList", [this](const httplib::Request& req, httplib::Response& res) {
            getPacketList(req, res);
        });

        __server.Post("/api/getPacketDetail", [this](const httplib::Request& req, httplib::Response& res) {
            getPacketDetail(req, res);
        });

        __server.Post("/api/getPacketCountInfo", [this](const httplib::Request& req, httplib::Response& res) {
            getPacketCountInfo(req, res);
        });

        __server.Post("/api/savePacket", [this](const httplib::Request& req, httplib::Response& res) {
            savePacket(req, res);
        });

        __server.Post("/api/exportPacket", [this](const httplib::Request& req, httplib::Response& res) {
            exportPacket(req, res);
        });
    }

    // 获取过滤器字段自动提示列表
    void getFilterFieldList(const httplib::Request& req, httplib::Response& res) {
        try {
            std::string keyword = getStringParam(req, "keyword");
            if (keyword.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            std::vector<std::string> fieldList;
            tsharkFilter.search(keyword, fieldList);
            sendDataList(res, fieldList);
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 分析离线数据包
    void analysisiFile(const httplib::Request& req, httplib::Response& res) {
        try {
            if (req.body.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 检查当前状态是否允许分析文件
            if (__tsharkManager.getWorkStatus() != STATUS_IDLE) {
                return sendErrorResponse(res, ERROR_STATUS_WRONG);
            }

            // 使用 RapidJSON 解析 JSON
            rapidjson::Document doc;
            if (doc.Parse(req.body.c_str()).HasParseError()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 提取数据包文件路径
            std::string filePath = doc["filePath"].GetString();
            if (!MiscUtil::fileExists(filePath.c_str())) {
                return sendErrorResponse(res, ERROR_FILE_NOTFOUND);
            }

            // 检查文件大小
            if (MiscUtil::getFileSize(filePath) > MAX_PACKET_PROCESS) {
                return sendErrorResponse(res, ERROR_FILE_TOOLARGE);
            }

            // 开始分析
            if (__tsharkManager.analysisFile(filePath)) {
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

    // 上传并分析离线数据包（multipart/form-data，字段名 file）
    void uploadAndAnalysis(const httplib::Request& req, httplib::Response& res) {
        struct AnalysisGuard {
            TSharkManager& manager;
            bool active = true;
            std::string cleanupPath;
            ~AnalysisGuard() {
                if (!cleanupPath.empty()) {
                    std::remove(cleanupPath.c_str());
                }
                if (active) {
                    manager.cancelBeginAnalysis();
                }
            }
        };

        try {
            if (!__tsharkManager.tryBeginAnalysis()) {
                res.status = 409;
                return sendErrorResponse(res, ERROR_STATUS_WRONG);
            }
            AnalysisGuard guard{__tsharkManager};

            auto fileIt = req.files.find("file");
            if (fileIt == req.files.end()) {
                res.status = 400;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "缺少上传文件字段 file");
            }

            const httplib::MultipartFormData& file = fileIt->second;
            if (file.content.empty()) {
                res.status = 400;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "上传文件内容为空");
            }

            const size_t maxUploadBytes = MiscUtil::getMaxUploadBytes();
            if (file.content.size() > maxUploadBytes) {
                res.status = 413;
                return sendErrorResponse(res, ERROR_FILE_TOOLARGE);
            }

            std::string sanitizedName;
            if (!MiscUtil::sanitizeUploadFilename(file.filename, sanitizedName)) {
                res.status = 400;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "非法文件名或不支持的文件扩展名（仅支持 .pcap/.pcapng/.cap）");
            }

            if (!MiscUtil::isValidCaptureMagic(file.content)) {
                res.status = 400;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "无效的 PCAP/PCAPNG 文件头");
            }

            std::string uploadsDir = MiscUtil::getDefaultDataDir() + "uploads";
            if (!MiscUtil::createDirectory(uploadsDir)) {
                res.status = 500;
                return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
            }

            std::string canonicalUploadsDir = MiscUtil::canonicalizePath(uploadsDir);
            if (canonicalUploadsDir.empty()) {
                res.status = 500;
                return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
            }

            std::string uniqueName = "upload_" + std::to_string(MiscUtil::getCurrentTimeMillis())
                + "_" + MiscUtil::getRandomString(8) + "_" + sanitizedName;
            std::string targetPath = MiscUtil::ensureTrailingSlash(canonicalUploadsDir) + uniqueName;

            {
                std::ofstream ofs(targetPath, std::ios::binary | std::ios::trunc);
                if (!ofs) {
                    res.status = 500;
                    return sendErrorResponse(res, ERROR_FILE_SAVE_FAILED);
                }
                guard.cleanupPath = targetPath;
                ofs.write(file.content.data(), static_cast<std::streamsize>(file.content.size()));
                ofs.flush();
                if (!ofs.good()) {
                    ofs.close();
                    res.status = 500;
                    return sendErrorResponse(res, ERROR_FILE_SAVE_FAILED);
                }
            }

            if (!MiscUtil::isPathInsideDir(targetPath, canonicalUploadsDir)) {
                res.status = 400;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "上传文件路径越界");
            }

            std::string canonicalTargetPath = MiscUtil::canonicalizePath(targetPath);
            if (canonicalTargetPath.empty()) {
                res.status = 500;
                return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
            }
            guard.cleanupPath = canonicalTargetPath;
            guard.active = false;

            if (__tsharkManager.analysisFile(canonicalTargetPath)) {
                guard.cleanupPath.clear();
                sendSuccessResponse(res);
            } else {
                sendErrorResponse(res, ERROR_TSHARK_WRONG);
            }
        } catch (const std::exception& e) {
            LOG_F(ERROR, "uploadAndAnalysis exception: %s", e.what());
            res.status = 500;
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 获得历史分析文件列表
    void getHistoryFileList(const httplib::Request& req, httplib::Response& res) {
        try {
            std::vector<std::string> historyList;
            __tsharkManager.getAnalysisFileHistory(historyList);
            sendDataList(res, historyList);
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 获取数据包列表
    void getPacketList(const httplib::Request &req, httplib::Response &res) {

        try {
            QueryCondition queryCondition;
            if (!parseQueryCondition(req, queryCondition)) {
                sendErrorResponse(res, ERROR_PARAMETER_WRONG);
                return;
            }

            // 调用 tSharkManager 的方法获取数据
            std::vector<PacketInfo> packetList;
            int total = 0;
            __tsharkManager.getPacketList(queryCondition, packetList, total);
            sendDataList(res, packetList, total);
        } catch (const std::exception &e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 获取数据包详情
    void getPacketDetail(const httplib::Request &req, httplib::Response &res) {

        try {

            if (req.body.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 使用 RapidJSON 解析 JSON
            rapidjson::Document doc;
            if (doc.Parse(req.body.c_str()).HasParseError()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 提取数据包编号参数
            uint32_t frameNumber = doc["frameNumber"].GetInt();

            // 获取数据包详情
            rapidjson::Document dataDoc;
            if (!__tsharkManager.getPacketDetailInfo(frameNumber, dataDoc)) {
                return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
            }

            // 字段翻译成中文
            translator.translateShowNameFields(dataDoc["proto"], dataDoc.GetAllocator());

            sendJsonResponse(res, dataDoc);
        } catch (const std::exception &e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_PARAMETER_WRONG);
        }
    }

    // 获取数据包统计数据
    void getPacketCountInfo(const httplib::Request& req, httplib::Response& res) {

        try {
            // 提取 URL 查询参数
            QueryCondition queryCondition;
            if (!parseQueryCondition(req, queryCondition)) {
                sendErrorResponse(res, ERROR_PARAMETER_WRONG);
                return;
            }

            // 调用 tSharkManager 的方法获取数据
            CountInfo countInfo = __tsharkManager.getPacketCountInfo(queryCondition);
            sendDataObject(res, countInfo);
        }
        catch (const std::exception& e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

    // 保存当前数据包（桌面端传 savePath；浏览器端省略 savePath 时返回二进制下载流）
    void savePacket(const httplib::Request &req, httplib::Response &res) {

        try {

            if (req.body.empty()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 使用 RapidJSON 解析 JSON
            rapidjson::Document doc;
            if (doc.Parse(req.body.c_str()).HasParseError() || !doc.IsObject()) {
                return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
            }

            // 提取保存路径和过滤器
            std::string savePath;
            if (doc.HasMember("savePath") && doc["savePath"].IsString()) {
                savePath = doc["savePath"].GetString();
            }

            std::string filter;
            if (doc.HasMember("filter") && doc["filter"].IsString()) {
                filter = doc["filter"].GetString();
            }

            if (savePath.empty()) {
                return exportPacketStream(filter, res);
            }

            std::string canonicalSavePath;
            if (!validateSavePath(savePath, canonicalSavePath)) {
                res.status = 403;
                return sendCustomErrorResponse(res, ERROR_PARAMETER_WRONG, "文件保存路径不允许在数据目录之外");
            }

            bool result = false;
            if (filter.empty()) {
                result = __tsharkManager.savePacket(canonicalSavePath);
            } else {
                result = __tsharkManager.saveFilterPacket(canonicalSavePath, filter);
            }

            if (result) {
                sendSuccessResponse(res);
            } else {
                sendErrorResponse(res, ERROR_FILE_SAVE_FAILED);
            }
        } catch (const std::exception &e) {
            // 如果发生异常，返回错误响应
            sendErrorResponse(res, ERROR_PARAMETER_WRONG);
        }
    }

    // 导出数据包为二进制下载流（严格在 <data_dir>/exports/ 下生成临时文件并清理）
    void exportPacket(const httplib::Request &req, httplib::Response &res) {
        try {
            std::string filter;
            if (!req.body.empty()) {
                rapidjson::Document doc;
                if (doc.Parse(req.body.c_str()).HasParseError() || !doc.IsObject()) {
                    res.status = 400;
                    return sendErrorResponse(res, ERROR_PARAMETER_WRONG);
                }
                if (doc.HasMember("filter") && doc["filter"].IsString()) {
                    filter = doc["filter"].GetString();
                }
            }
            exportPacketStream(filter, res);
        } catch (const std::exception &e) {
            LOG_F(ERROR, "exportPacket exception: %s", e.what());
            res.status = 500;
            sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }
    }

private:
    bool validateSavePath(const std::string& rawSavePath, std::string& outCanonicalPath) {
        if (rawSavePath.empty() || rawSavePath.find('\0') != std::string::npos) {
            return false;
        }
        // 拒绝任何 .. 路径段
        size_t start = 0;
        while (start <= rawSavePath.size()) {
            size_t sep = rawSavePath.find_first_of("/\\", start);
            std::string segment = (sep == std::string::npos)
                ? rawSavePath.substr(start)
                : rawSavePath.substr(start, sep - start);
            if (segment == "..") {
                return false;
            }
            if (sep == std::string::npos) {
                break;
            }
            start = sep + 1;
        }

        size_t slashPos = rawSavePath.find_last_of("/\\");
        if (slashPos == std::string::npos || slashPos == rawSavePath.size() - 1) {
            return false;
        }
        std::string parentDir = rawSavePath.substr(0, slashPos);
        if (parentDir.empty()) {
            return false;
        }
        std::string fileName = rawSavePath.substr(slashPos + 1);
        if (fileName.empty() || fileName == "." || fileName == "..") {
            return false;
        }

        size_t dotPos = fileName.find_last_of('.');
        if (dotPos == std::string::npos || dotPos == 0) {
            return false;
        }
        std::string lowerExt = fileName.substr(dotPos);
        std::transform(lowerExt.begin(), lowerExt.end(), lowerExt.begin(), [](unsigned char c) {
            return static_cast<char>(std::tolower(c));
        });
        if (lowerExt != ".pcap" && lowerExt != ".pcapng" && lowerExt != ".cap") {
            return false;
        }

        std::string dataDir = MiscUtil::getDefaultDataDir();
        if (!MiscUtil::createDirectory(dataDir)) {
            return false;
        }
        std::string canonicalDataDir = MiscUtil::canonicalizePath(dataDir);
        std::string canonicalParent = MiscUtil::canonicalizePath(parentDir);
        if (canonicalDataDir.empty() || canonicalParent.empty()) {
            return false;
        }
        if (canonicalParent != canonicalDataDir && !MiscUtil::isPathInsideDir(canonicalParent, canonicalDataDir)) {
            return false;
        }
        if (MiscUtil::fileExists(rawSavePath) && !MiscUtil::isPathInsideDir(rawSavePath, canonicalDataDir)) {
            return false;
        }

        outCanonicalPath = MiscUtil::ensureTrailingSlash(canonicalParent) + fileName;
        return true;
    }

    void sendCustomErrorResponse(httplib::Response &res, int errorCode, const std::string& msg) {
        rapidjson::Document resDoc;
        rapidjson::Document::AllocatorType& allocator = resDoc.GetAllocator();
        resDoc.SetObject();
        resDoc.AddMember("code", errorCode, allocator);
        resDoc.AddMember("msg", rapidjson::Value(msg.c_str(), allocator), allocator);

        rapidjson::StringBuffer buffer;
        rapidjson::Writer<rapidjson::StringBuffer> writer(buffer);
        resDoc.Accept(writer);

        res.set_content(buffer.GetString(), "application/json");
    }

    void exportPacketStream(const std::string& filter, httplib::Response& res) {
        std::string exportsDir = MiscUtil::getDefaultDataDir() + "exports";
        if (!MiscUtil::createDirectory(exportsDir)) {
            res.status = 500;
            return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }

        std::string canonicalExportsDir = MiscUtil::canonicalizePath(exportsDir);
        if (canonicalExportsDir.empty()) {
            res.status = 500;
            return sendErrorResponse(res, ERROR_INTERNAL_WRONG);
        }

        std::string tempName = "export_" + std::to_string(MiscUtil::getCurrentTimeMillis())
            + "_" + MiscUtil::getRandomString(8) + ".pcapng";
        std::string tempPath = MiscUtil::ensureTrailingSlash(canonicalExportsDir) + tempName;

        bool result = false;
        if (filter.empty()) {
            result = __tsharkManager.savePacket(tempPath);
        } else {
            result = __tsharkManager.saveFilterPacket(tempPath, filter);
        }

        if (!result || !MiscUtil::fileExists(tempPath) || !MiscUtil::isPathInsideDir(tempPath, canonicalExportsDir)) {
            std::remove(tempPath.c_str());
            res.status = 400;
            return sendErrorResponse(res, ERROR_FILE_SAVE_FAILED);
        }

        std::string binaryData;
        bool readOk = MiscUtil::readEntireFile(tempPath, binaryData);
        std::remove(tempPath.c_str());

        if (!readOk || binaryData.empty()) {
            res.status = 500;
            return sendErrorResponse(res, ERROR_FILE_SAVE_FAILED);
        }

        res.set_header("Content-Disposition", "attachment; filename=\"capture.pcapng\"");
        res.set_content(binaryData, "application/octet-stream");
    }

    TSharkTranslator translator;
    TSharkFilter tsharkFilter;
};


#endif //TSHARK_SERVER_PACKET_CONTROLLER_HPP
