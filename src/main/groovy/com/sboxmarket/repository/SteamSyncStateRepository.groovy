package com.sboxmarket.repository

import com.sboxmarket.model.SteamSyncState
import org.springframework.data.jpa.repository.JpaRepository

interface SteamSyncStateRepository extends JpaRepository<SteamSyncState, Long> {
}
