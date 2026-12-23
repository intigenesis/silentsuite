package io.silentsuite.sync.ui.agenda

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import android.content.Context
import android.view.View

data class AgendaRow(
    val id: String,
    val date: String,
    val time: String,
    val title: String,
    val color: Int,
)

fun agendaView(
    context: Context, rows: List<AgendaRow>,
    background: Int, surface: Int, outline: Int, foreground: Int, secondary: Int
): View = ComposeView(context).apply {
    setContent {
        NativeAgenda(rows, Color(background), Color(surface), Color(outline), Color(foreground), Color(secondary))
    }
}

@Composable
private fun NativeAgenda(
    rows: List<AgendaRow>, background: Color, surface: Color, outline: Color, foreground: Color, secondary: Color
) {
    val card = RoundedCornerShape(8.dp)
    val titleStyle = TextStyle(color = foreground, fontSize = 14.sp, fontWeight = FontWeight.Medium)
    val timeStyle = TextStyle(color = secondary, fontSize = 13.sp)

    LazyColumn(
        modifier = Modifier.fillMaxSize().background(background),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (rows.isEmpty()) {
            item { BasicText(stringResource(R.string.native_agenda_empty), style = timeStyle) }
        }
        itemsIndexed(rows, key = { _, row -> row.id }) { index, row ->
            if (index == 0 || rows[index - 1].date != row.date) {
                BasicText(
                    text = row.date,
                    modifier = Modifier.padding(vertical = 8.dp).semantics { heading() },
                    style = titleStyle.copy(fontWeight = FontWeight.Bold),
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth()
                    .background(surface, card)
                    .border(1.dp, outline, card)
                    .padding(12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Spacer(
                    Modifier.padding(top = 4.dp)
                        .size(10.dp)
                        .background(Color(row.color), CircleShape)
                        .border(1.dp, secondary, CircleShape)
                )
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    BasicText(row.title, style = titleStyle)
                    BasicText(row.time, style = timeStyle)
                }
            }
        }
    }
}
