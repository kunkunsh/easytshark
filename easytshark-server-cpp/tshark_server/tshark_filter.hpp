#ifndef TSHARK_FILTER_HPP
#define TSHARK_FILTER_HPP
#include <iostream>
#include <fstream>
#include <string>
#include <set>
#include <vector>
#include "third_library/sqlite3/sqlite3.h"
#include "third_library/loguru/loguru.hpp"
#include "process_util.hpp"
#include "misc_util.hpp"

class TSharkFilter {

public:
    TSharkFilter() {
        // 解析 tshark_fields.db 路径：--resource_dir -> executable dir -> data dir
        std::string dbPath = MiscUtil::resolveResourceFile("tshark_fields.db", ProcessUtil::getExecutableDir());
        if (dbPath.empty()) {
            LOG_F(WARNING, "未找到 tshark_fields.db (resource_dir/exe_dir/data_dir)，过滤字段提示不可用");
            db = nullptr;
            return;
        }
        // 以只读方式打开 SQLite 数据库
        if (sqlite3_open_v2(dbPath.c_str(), &db, SQLITE_OPEN_READONLY, nullptr) != SQLITE_OK) {
            LOG_F(WARNING, "无法打开数据库(%s): %s", dbPath.c_str(), db ? sqlite3_errmsg(db) : "unknown");
            if (db) {
                sqlite3_close(db);
                db = nullptr;
            }
        } else {
            LOG_F(INFO, "打开tshark字段数据库成功: %s", dbPath.c_str());
        }
    }

    // 析构函数，关闭数据库连接
    ~TSharkFilter() {
        if (db) {
            sqlite3_close(db);
            db = nullptr;
        }
    }

    void search(std::string keyword, std::vector<std::string> &results) {
        if (!db) {
            return;
        }
        // 准备查询语句
        sqlite3_stmt* stmt;
        const char* searchSQL = "SELECT field FROM records WHERE field LIKE ? LIMIT 100;";
        if (sqlite3_prepare_v2(db, searchSQL, -1, &stmt, nullptr) != SQLITE_OK) {
            LOG_F(ERROR, "准备 SQL 查询失败: %s", sqlite3_errmsg(db));
            return;
        }

        // 绑定搜索关键字
        std::string likePattern = keyword + "%";
        sqlite3_bind_text(stmt, 1, likePattern.c_str(), -1, SQLITE_TRANSIENT);

        // 执行查询并输出结果
        while (sqlite3_step(stmt) == SQLITE_ROW) {
            const char* result = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 0));
            results.push_back(result);
        }

        // 清理资源
        sqlite3_finalize(stmt);
    }

private:
    sqlite3* db = nullptr;
};

#endif // TSHARK_FILTER_HPP