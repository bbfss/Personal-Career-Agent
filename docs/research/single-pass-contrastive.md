# B：在同一次业务决策中学习口吻

仅当进程显式设置 `PCA_RESEARCH_SINGLE_PASS=1` 时，在现有外部客服 system prompt 末尾附加单次生成约束。保持原有 SOP、Wiki、工具权限、动态示范检索和渠道投递的结构，不新建工具，不加一次改写请求。这里只提供研究开关，不应为生产进程开启。

与两阶段的区别：B 直接根据本轮业务证据、客户问法和训练侧表达示例生成，不看到中性草稿或该题员工原答；A 拿已经写好的业务草稿做改写。工具回执的真实性仍由应用保证，单靠提示词不能证明业务正确。

离线运行：以已安装的本地 Ollama 模型 `qwen3:4b-instruct-2507` 配置仅回环监听、禁用云端。共享 cases 的每行另含不带员工措辞的 `evidence: ["已核实的条件或事实"]`。运行 `python scripts/replay_constrained_single_pass.py --cases LOCAL_CASES --out NEW_LOCAL_OUTPUT --port 19371`；输出须保存在工作树外，不要提交。本脚本不使用 WeChat、不向外部 API 发送数据，拒绝 HTTP 跳转。它检验固定证据下的最后回复，不是生产工具路由或真实收据的端到端证明。
