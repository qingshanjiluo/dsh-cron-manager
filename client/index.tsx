import React from 'react';

interface SettingsProps {
  config: {
    enabled: boolean;
    shell: string;
    logFile: string;
  };
  onChange: (config: any) => void;
}

export default function Settings({ config, onChange }: SettingsProps) {
  return (
    <div className="cron-manager-settings">
      <h3>定时任务管理设置</h3>
      
      <div className="setting-item">
        <label>
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => onChange({ ...config, enabled: e.target.checked })}
          />
          启用插件
        </label>
      </div>

      <div className="setting-item">
        <label>Shell 路径</label>
        <input
          type="text"
          value={config.shell}
          onChange={(e) => onChange({ ...config, shell: e.target.value })}
          placeholder="/bin/bash"
        />
      </div>

      <div className="setting-item">
        <label>日志文件路径</label>
        <input
          type="text"
          value={config.logFile}
          onChange={(e) => onChange({ ...config, logFile: e.target.value })}
          placeholder=".cron-logs.json"
        />
      </div>
    </div>
  );
}