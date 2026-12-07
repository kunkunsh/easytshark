import React from 'react';
import { Button, Message } from '@arco-design/web-react';
import { saveFile } from '@/platform/shell';

function SaveData({ filter = null }) {
    // 保存过滤条件
    const saveData = async () => {
        try {
            const saved = await saveFile({
                suggestedName: 'easytshark-filtered.pcapng',
                filter: filter || '',
                savePacketPayload: { filter }
            });
            if (saved) {
                Message.success('保存成功')
            }
        } catch (error) {
            // console.error('文件选择或读取失败:', error);
        }
    }
    return <Button type="primary" style={{ position: 'absolute', top: 14, zIndex: 999, left: 480 }} onClick={saveData}>保存筛选结果</Button>;
}

export default SaveData;
