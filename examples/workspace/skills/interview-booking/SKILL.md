---
name: 预约站点面试
description: 骑手确认岗位意向、询问怎么去站点或希望预约到站面试时使用
enabled: true
tools:
  - check_job_available
  - send_map_location
  - schedule_interview
  - update_rider_profile
---
# 预约站点面试流程

1. **核对基本条件**：确认骑手所在城市、常驻区县与意向班次（全职/兼职/早晚班），若有新增信息先调用 `update_rider_profile` 写入档案。
2. **核实岗位名额**：调用 `check_job_available` 确认目标站点仍在招且有剩余名额；若名额待确认（`remaining` 为空），说明需和站长核实，不直接承诺名额。
3. **发送站点定位**：确定具体岗位后，调用 `send_map_location` 发送站点地图卡片，方便骑手查看路线。
4. **确认到站时间并登记**：与骑手商定具体日期（`YYYY-MM-DD`）和时间段后，调用 `schedule_interview` 登记面试时间与站点名称，并将阶段更新为 `待面试`。
5. **行前提醒**：口头提醒携带身份证原件（已有健康证的一并带上），同时说明全程不收押金或报名费；具体入职排班由站长面谈后确认。
