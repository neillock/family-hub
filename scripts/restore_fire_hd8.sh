#!/usr/bin/env zsh
# Reversible rollback script to re-enable any packages disabled on a Fire HD 8
set -u
SERIAL="${1:-}"
if [[ -n "${SERIAL}" ]]; then
  ADB=(adb -s "${SERIAL}")
else
  ADB=(adb)
fi
echo "Restoring disabled packages and animations..."
"${ADB[@]}" shell settings put global window_animation_scale 1
"${ADB[@]}" shell settings put global transition_animation_scale 1
"${ADB[@]}" shell settings put global animator_duration_scale 1
"${ADB[@]}" shell pm enable --user 0 com.amazon.tahoe
"${ADB[@]}" shell pm enable --user 0 com.amazon.comms.kids
"${ADB[@]}" shell pm enable --user 0 com.amazon.cloud9.kids
"${ADB[@]}" shell pm enable --user 0 com.amazon.dee.app
"${ADB[@]}" shell pm enable --user 0 com.amazon.alexa.multimodal.gemini
"${ADB[@]}" shell pm enable --user 0 amazon.speech.sim
"${ADB[@]}" shell pm enable --user 0 amazon.speech.davs.davcservice
"${ADB[@]}" shell pm enable --user 0 com.amazon.redstone
"${ADB[@]}" shell pm enable --user 0 com.amazon.windowshop
"${ADB[@]}" shell pm enable --user 0 com.amazon.avod
"${ADB[@]}" shell pm enable --user 0 com.amazon.mp3
"${ADB[@]}" shell pm enable --user 0 com.amazon.photos
"${ADB[@]}" shell pm enable --user 0 com.amazon.kindle
"${ADB[@]}" shell pm enable --user 0 com.audible.application.kindle
"${ADB[@]}" shell pm enable --user 0 com.amazon.ags.app
"${ADB[@]}" shell pm enable --user 0 com.amazon.imdb.tv.mobile.app
"${ADB[@]}" shell pm enable --user 0 com.amazon.weather
"${ADB[@]}" shell pm enable --user 0 com.amazon.android.marketplace
"${ADB[@]}" shell pm enable --user 0 com.kingsoft.office.amz
"${ADB[@]}" shell pm enable --user 0 com.amazon.firespotlight
"${ADB[@]}" shell pm enable --user 0 com.amazon.sneakpeek
"${ADB[@]}" shell pm enable --user 0 com.amazon.kor.demo
"${ADB[@]}" shell pm enable --user 0 com.amazon.dp.contacts
"${ADB[@]}" shell pm enable --user 0 com.amazon.dp.fbcontacts
"${ADB[@]}" shell pm enable --user 0 com.android.email
"${ADB[@]}" shell pm enable --user 0 com.amazon.tv.ottssocompanionapp
"${ADB[@]}" shell pm enable --user 0 com.amazon.kindle.unifiedSearch
"${ADB[@]}" shell pm enable --user 0 com.amazon.kindle.starsight
"${ADB[@]}" shell pm enable --user 0 com.amazon.hedwig
"${ADB[@]}" shell pm enable --user 0 com.amazon.bioscope
"${ADB[@]}" shell pm enable --user 0 com.amazon.whisperplay.contracts
"${ADB[@]}" shell pm enable --user 0 com.amazon.device.backup
"${ADB[@]}" shell pm enable --user 0 com.amazon.device.sale.service
"${ADB[@]}" shell pm enable --user 0 com.amazon.advertisingidsettings
"${ADB[@]}" shell pm enable --user 0 com.amazon.hybridadidservice
"${ADB[@]}" shell pm enable --user 0 com.amazon.shpm
"${ADB[@]}" shell pm enable --user 0 com.amazon.tcomm.jackson
"${ADB[@]}" shell pm enable --user 0 com.amazon.communication.discovery
"${ADB[@]}" shell pm enable --user 0 jp.co.omronsoft.iwnnime.mlaz
"${ADB[@]}" shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.kokr_az
"${ADB[@]}" shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.zhcn_az
"${ADB[@]}" shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.zhtw_az
"${ADB[@]}" shell pm enable --user 0 com.amazon.client.metrics.api
"${ADB[@]}" shell pm enable --user 0 com.amazon.dp.logger
"${ADB[@]}" shell pm enable --user 0 com.amazon.recess
"${ADB[@]}" shell pm enable --user 0 com.amazon.wirelessmetrics.service
"${ADB[@]}" shell pm enable --user 0 com.amazon.connectivitydiag
"${ADB[@]}" shell pm enable --user 0 com.amazon.media.session.monitor
"${ADB[@]}" shell pm enable --user 0 com.amazon.aca
"${ADB[@]}" shell cmd appops set com.amazon.venezia RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.venezia RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.client.metrics RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.client.metrics RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.metrics RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.metrics RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.logmanager RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.logmanager RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.crashmanager RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.device.crashmanager RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.whisperlink.core.android RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.whisperlink.core.android RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.whisperlink.activityview.android RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.whisperlink.activityview.android RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.csapp RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.csapp RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.tcomm RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.tcomm RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.tcomm.client RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.tcomm.client RUN_ANY_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.kindle.kso RUN_IN_BACKGROUND allow
"${ADB[@]}" shell cmd appops set com.amazon.kindle.kso RUN_ANY_IN_BACKGROUND allow
