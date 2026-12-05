// 设置 › 账号与访问 —— 已与「环境」融合为「环境与账号」一页（见 ./Environments）。
// 保留本入口兼容旧链接 `#/account`：直接渲染融合页，登录方式、新设备二次验证、临时局域网配对与 VPS 绑定都收纳在页内「访问与安全」。
import Environments from "./Environments";

export default function Account() {
  return <Environments />;
}
