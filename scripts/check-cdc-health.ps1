param(
  [string]$ShopId = "01a1867d-a1a6-7089-bcab-92e2898d0680"
)

$hasError = $false

Write-Host "=== 1. Docker Containers ==="
docker ps --format "table {{.Names}}`t{{.Status}}" | Select-String -Pattern "NAMES|auth-user-kafka-1|product-catalog-mongodb|product-catalog-kafka-connect|inventory-services-mysql-1|inventory-services-inventory-service-1"
if ($LASTEXITCODE -ne 0) { $hasError = $true }

Write-Host "`n=== 2. Named Volumes ==="
$kVol = ((docker inspect auth-user-kafka-1 --format '{{json .Mounts}}' | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { $_.Destination -eq '/var/lib/kafka/data' }).Name
$mVol = ((docker inspect inventory-services-mysql-1 --format '{{json .Mounts}}' | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { $_.Destination -eq '/var/lib/mysql' }).Name
Write-Host "Kafka volume: $kVol"
Write-Host "Inventory MySQL volume: $mVol"
if ($kVol -ne "auth_user_kafka_data") {
  Write-Host "ERROR: Kafka volume is '$kVol', expected 'auth_user_kafka_data'" -ForegroundColor Red
  $hasError = $true
}
if ($mVol -ne "inventory-services-mysql-data") {
  Write-Host "ERROR: Inventory MySQL volume is '$mVol', expected 'inventory-services-mysql-data'" -ForegroundColor Red
  $hasError = $true
}

Write-Host "`n=== 3. Kafka Connect & Connector ==="
try {
  $st = Invoke-RestMethod -Uri "http://localhost:8083/connectors/product-catalog-outbox-connector/status" -TimeoutSec 5
  Write-Host ("Connector: {0} | Tasks: {1}" -f $st.connector.state, (($st.tasks | ForEach-Object { "$($_.id):$($_.state)" }) -join ", "))
  if ($st.connector.state -ne "RUNNING" -or -not $st.tasks -or ($st.tasks | Where-Object { $_.state -ne "RUNNING" })) {
    Write-Host "ERROR: Connector or task is not RUNNING" -ForegroundColor Red
    $hasError = $true
  }
} catch {
  Write-Host "ERROR querying Kafka Connect: $($_.Exception.Message)" -ForegroundColor Red
  $hasError = $true
}

Write-Host "`n=== 4. Kafka Topics & Consumer Lag ==="
$topics = docker exec auth-user-kafka-1 /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list 2>$null
$requiredTopics = @("product.events.v1", "sku.events.v1", "order.events.v1", "inventory.events.v1")
foreach ($t in $requiredTopics) {
  if ($topics -notcontains $t) {
    Write-Host "ERROR: Missing required Kafka topic '$t'" -ForegroundColor Red
    $hasError = $true
  }
}
$topics | Select-String -Pattern "product\.events|sku\.events|order\.events|inventory\.events"
docker exec auth-user-kafka-1 /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group inventory-service-group
if ($LASTEXITCODE -ne 0) { $hasError = $true }

Write-Host "`n=== 5. MySQL inventory_items ==="
docker exec inventory-services-mysql-1 mysql -uinventory -pinventory -D inventorydb -e "SELECT BIN_TO_UUID(shop_id) AS shop_id, status, COUNT(*) AS cnt FROM inventory_items GROUP BY shop_id, status;" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host "ERROR querying MySQL inventory_items" -ForegroundColor Red
  $hasError = $true
}

Write-Host "`n=== 6. Seller Inventory API ==="
try {
  $headers = @{
    "X-User-ID" = "01a1867a-572b-7dbb-ba40-d599da57622a"
    "X-User-Roles" = "SELLER"
    "X-User-Shop-Scope" = $ShopId
  }
  $resp = Invoke-RestMethod -Uri "http://localhost:8082/seller/inventory?page=1&size=20" -Headers $headers -TimeoutSec 5
  Write-Host ("HTTP 200 | data.Count={0} | meta.total={1}" -f $resp.data.Count, $resp.meta.total)
  if ($resp.meta.total -le 0) {
    Write-Host "ERROR: Seller Inventory API returned meta.total=$($resp.meta.total)" -ForegroundColor Red
    $hasError = $true
  }
} catch {
  Write-Host "ERROR querying Inventory API: $($_.Exception.Message)" -ForegroundColor Red
  $hasError = $true
}

if ($hasError) {
  Write-Host "`n[FAIL] CDC health check detected one or more critical errors." -ForegroundColor Red
  exit 1
}
Write-Host "`n[PASS] All CDC health checks passed." -ForegroundColor Green
exit 0
