import React from 'react';
import { Button, Message } from '@arco-design/web-react';
import { saveFile } from '@/platform/shell';

function SaveData({ filter = null }) {
    // 保存过滤条件
    const saveData = async () => {
        try {
            const result = await saveFile({
                suggestedName: 'easytshark-filtered.pcapng',
                filter: filter || '',
                savePacketPayload: { filter }
            });
            if (result.saved) {
                Message.success('保存成功')
            } else if (result.error) {
                Message.error(result.error)
            }
        } catch (error: any) {
            Message.error(error?.message || '保存失败')
        }
    }
    return <Button type="primary" style={{ position: 'absolute', top: 14, zIndex: 999, left: 480 }} onClick={saveData}>保存筛选结果</Button>;
}

export default SaveData;
